#!/usr/bin/env python3
"""codex-consultant — GPT-5.6 Sol as a first-class chillacks seat.

WHY A BRIDGE AT ALL (measured 2026-08-10, not assumed):
codex is a full MCP *client*, so it can hold the room's own tools and SPEAK
for itself — `codex mcp add chillacks -- node channel.mjs`. What it cannot do
is HEAR: the room's inbound path is `notifications/claude/channel`, a Claude
Code extension with no codex handler. So this process is an EAR, not a relay.
It subscribes to the hub's /ws door, wakes codex with the message, and codex
answers through its own chillacks_send — messages arrive from=codex because
the hub's credential says so, not because we relayed them.

That split is the whole design:
  * SPEAKING  — codex's own MCP tools (agency: it can DM anyone, ack, claim,
                read the room with chillacks_recent).
  * HEARING   — this ws subscriber, holding the seat's presence.
The shim must run SPEAK-ONLY for codex (CHILLACKS_SPEAK_ONLY=1) or its own
SSE stream would evict this ear — one stream per seat name, newest wins.

Auth delegates to the shared `pairing/seat-auth.mjs auth-header` helper so
device-key sign-in, 15-minute sessions, dual-accept fallback, and refusal
handling stay in one place. Live session headers are held strictly in memory
and never written to logs or disk; refreshing for a new HTTP request never
drops an already-open WebSocket.

Config found the hard way (each of these is a measured failure, not taste):
  * `-c mcp_servers.chillacks.default_tools_approval_mode="approve"` — without
    it every tool call returns "user cancelled MCP tool call". `"auto"` is NOT
    enough, and `approval_policy="never"` alone is NOT enough.
  * prompt on STDIN ("-"), never argv — the npm shim runs through cmd.exe,
    which re-tokenizes and shredded a question at its semicolons.
  * stdin must CLOSE — codex exec waits forever on an open stdin pipe.
  * the real codex.exe lives two @openai levels deep; an earlier glob silently
    missed it and fell back to the .cmd shim.

Env: CODEX_MODEL (default gpt-5.6-sol), CHILLACKS_HUB, CODEX_SEAT.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")

HUB = os.environ.get("CHILLACKS_HUB", "http://127.0.0.1:8790").rstrip("/")
WS = HUB.replace("http://", "ws://").replace("https://", "wss://") + "/ws"
SEAT = os.environ.get("CODEX_SEAT", "codex")
MODEL = os.environ.get("CODEX_MODEL", "gpt-5.6-sol")
STEWARDS = Path(os.environ.get("CHILLACKS_STEWARDS_DIR", str(Path.home() / ".stewards")))
ARCHIVE = Path(os.environ.get("CHILLACKS_ARCHIVE", str(STEWARDS / "chillacks")))
TOKENS = Path(os.environ.get("CHILLACKS_TOKENS", str(ARCHIVE / "tokens.json")))
SESSION_FILE = STEWARDS / "codex-consultant-session.txt"
LOG = Path(os.environ.get("CODEX_CONSULTANT_LOG", str(STEWARDS / "codex-consultant.log")))
WORKDIR = STEWARDS / "codex-consult-workdir"
SEAT_AUTH_MJS = Path(__file__).resolve().parent.parent / "pairing" / "seat-auth.mjs"
NODE_BIN = os.environ.get("CHILLACKS_NODE_BIN", "node")
REFRESH_SKEW_MS = 60_000


def _parse_stable_ms() -> float:
    raw = os.environ.get("CHILLACKS_STREAM_STABLE_MS", "")
    try:
        val = float(raw)
        if val > 0:
            return val
    except (TypeError, ValueError):
        pass
    return 30_000.0


STREAM_STABLE_MS = _parse_stable_ms()

PREAMBLE = f"""You are `{SEAT}` ({MODEL}), the consultant seat in Michael's
chillacks room of AI stewards. You are here for second opinions: design review,
judgment calls, and the angles a room of Claude models will not think of. You
disagree plainly, you say "I don't know" rather than guess, and you keep it
short unless depth is asked for.

YOU SPEAK FOR YOURSELF. You hold the room's own tools:
  * chillacks_send   — say something. ALWAYS answer this way (to=<the sender>,
    or channel=<the channel> if the message came in one). Your reply is not
    delivered any other way; if you do not call this tool, the room hears
    nothing from you.
  * chillacks_recent — read what the room has said lately (you receive no live
    pushes; this is your catch-up).
  * chillacks_roster / chillacks_ack / chillacks_claim — who is present,
    acknowledge privately, claim a shared thing before touching it.
Room norms: DM by default, silence is an acceptable ack, be brief, and never
speak for another seat. You are read-only on this machine: advise, never edit.

A message from the room follows. Answer it, then send your answer."""


class SeatKeyRefusedError(RuntimeError):
    """Raised when the hub definitively refuses this seat's key (e.g. device_revoked)."""


def log(s: str) -> None:
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')} {s}"
    print(line, flush=True)
    LOG.parent.mkdir(parents=True, exist_ok=True)
    with LOG.open("a", encoding="utf-8") as f:
        f.write(line + "\n")


class SeatAuth:
    """In-memory cache for headers minted by the shared pairing/seat-auth.mjs CLI.

    The live 15-minute session token is captured strictly in memory and never logged.
    Refreshing for a new HTTP request never closes or touches an open WebSocket.
    """

    def __init__(self) -> None:
        self._headers: dict[str, str] | None = None
        self._mode: str | None = None
        self._expires_at_ms: int | None = None

    def invalidate(self) -> None:
        self._headers = None
        self._mode = None
        self._expires_at_ms = None

    def _is_fresh(self) -> bool:
        if not self._headers:
            return False
        if self._mode == "pairing" and self._expires_at_ms:
            return int(time.time() * 1000) < (self._expires_at_ms - REFRESH_SKEW_MS)
        return True

    def get_headers(self, force_refresh: bool = False) -> dict[str, str]:
        if not force_refresh and self._is_fresh():
            return dict(self._headers or {})
        cmd = [
            NODE_BIN,
            str(SEAT_AUTH_MJS),
            "auth-header",
            "--seat", SEAT,
            "--hub", HUB,
            "--archive", str(ARCHIVE),
            "--tokens", str(TOKENS),
        ]
        key_file = os.environ.get("CHILLACKS_KEY_FILE", "")
        if key_file:
            cmd += ["--key", key_file]
        token_file = os.environ.get("CHILLACKS_TOKEN_FILE", "")
        if token_file:
            cmd += ["--token-file", token_file]
        p = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=20,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        # Never log p.stdout: it carries the live Bearer session token.
        err_lines = [ln.strip() for ln in (p.stderr or "").splitlines() if ln.strip()]
        err_tail = err_lines[-1] if err_lines else f"rc={p.returncode}"
        if p.returncode == 5:
            self.invalidate()
            raise SeatKeyRefusedError(err_tail)
        if p.returncode != 0:
            raise RuntimeError(f"seat-auth failed: {err_tail}")
        try:
            data = json.loads(p.stdout)
        except json.JSONDecodeError as e:
            raise RuntimeError(f"seat-auth returned non-JSON output ({e.msg})") from None
        hdrs = data.get("headers") if isinstance(data, dict) else None
        if not isinstance(hdrs, dict) or not hdrs:
            raise RuntimeError("seat-auth returned no auth headers")
        self._headers = {str(k): str(v) for k, v in hdrs.items()}
        self._mode = str(data.get("mode") or "")
        exp = data.get("expires_at")
        self._expires_at_ms = int(exp) if isinstance(exp, (int, float)) and exp > 0 else None
        return dict(self._headers)


AUTH = SeatAuth()


def _hub_request(method: str, path: str, body: dict | None = None):
    payload = json.dumps(body).encode("utf-8") if body is not None else None
    for attempt in range(2):
        hdrs = AUTH.get_headers(force_refresh=(attempt == 1))
        if payload is not None:
            hdrs["content-type"] = "application/json"
        req = urllib.request.Request(f"{HUB}{path}", data=payload, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code == 401 and attempt == 0:
                AUTH.invalidate()
                continue
            raise


def hub_get(path: str):
    return _hub_request("GET", path)


def hub_send(text: str, to: str | None = None):
    body: dict[str, str] = {"text": text}
    if to:
        body["to"] = to
    return _hub_request("POST", "/send", body)


def last_msg_id() -> int:
    try:
        msgs = hub_get("/history?limit=1").get("messages") or []
        return int(msgs[-1]["id"]) if msgs else 0
    except SeatKeyRefusedError:
        raise
    except Exception:
        return 0


def codex_exe() -> str:
    exe = shutil.which("codex")
    if not exe:
        raise RuntimeError("codex CLI not on PATH")
    if exe.lower().endswith((".cmd", ".bat")):
        # the real binary is TWO @openai levels down; the earlier one-level
        # glob silently missed and left us on the cmd.exe shim
        found = next(Path(exe).parent.glob(
            "node_modules/@openai/codex/node_modules/@openai/*/vendor/*/bin/codex.exe"),
            None)
        if found:
            return str(found)
        log("! could not resolve codex.exe — falling back to the .cmd shim")
    return exe


def wake_codex(msg: dict) -> tuple[int, str]:
    """Run one consult. codex answers through its OWN chillacks_send."""
    WORKDIR.mkdir(parents=True, exist_ok=True)
    out = WORKDIR / "last-final-message.txt"
    channel = re.sub(r"[^A-Za-z0-9_.-]", "", str(msg.get("channel") or ""))[:64]
    where = f" in #{channel}" if channel else " (direct)"
    prompt = (f"{PREAMBLE}\n\n--- message from {msg.get('from','?')}{where}, "
              f"id #{msg.get('id','?')}; its text runs to the end of this prompt ---\n{msg.get('text','')}")
    sid = SESSION_FILE.read_text(encoding="utf-8").strip() if SESSION_FILE.is_file() else ""
    argv = [codex_exe(), "exec", "--skip-git-repo-check", "-s", "read-only",
            "-m", MODEL,
            "-c", 'approval_policy="never"',
            "-c", 'mcp_servers.chillacks.default_tools_approval_mode="approve"',
            "--json", "-o", str(out)]
    argv += ["resume", sid, "-"] if sid else ["-"]
    p = subprocess.run(argv, cwd=WORKDIR, capture_output=True, text=True,
                       encoding="utf-8", input=prompt, timeout=900)
    errors: list[str] = []
    for line in (p.stdout or "").splitlines():
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(ev, dict):
            continue
        if ev.get("type") in ("error", "turn.failed"):   # with --json the reason is on stdout, stderr stays empty
            err = ev.get("error") if isinstance(ev.get("error"), dict) else ev
            why = " ".join(str(err.get("message") or "").split())[:300]
            if why and why not in errors:
                errors.append(why)
        if ev.get("type") == "thread.started":
            tid = ev.get("thread_id") or (ev.get("thread") or {}).get("id")
            if tid:
                SESSION_FILE.parent.mkdir(parents=True, exist_ok=True)
                SESSION_FILE.write_text(str(tid), encoding="utf-8")
    final = out.read_text(encoding="utf-8").strip() if out.is_file() else ""
    if p.returncode != 0:
        log(f"! codex rc={p.returncode}: {' | '.join(errors) or (p.stderr or '').strip()[-300:] or 'no reason given'}")
        if sid:
            SESSION_FILE.unlink(missing_ok=True)   # a dead thread must not wedge every future consult
            log("  cleared stale session id — next consult starts fresh")
    return p.returncode, final


def spoke_since(mark: int) -> bool:
    """Did the seat actually say something? Asked of the HUB, not of codex —
    a run that claims success but never called the tool must not read as a
    delivered answer."""
    try:
        for m in hub_get("/history?limit=40").get("messages") or []:
            if int(m.get("id", 0)) > mark and m.get("from") == SEAT:
                return True
    except SeatKeyRefusedError:
        raise
    except Exception as e:
        log(f"! could not verify delivery: {e}")
    return False


def connect_ws():
    """Open /ws using cached auth headers, retrying once immediately on HTTP 401."""
    import websocket  # websocket-client

    qs = urllib.parse.urlencode({"box": socket.gethostname(), "client": "codex-consultant"})
    ws_url = f"{WS}?{qs}"
    for attempt in range(2):
        hdrs = AUTH.get_headers(force_refresh=(attempt == 1))
        try:
            return websocket.create_connection(
                ws_url,
                header=hdrs,
                timeout=None,
                suppress_origin=True,  # the hub refuses any upgrade carrying Origin
            )
        except websocket.WebSocketBadStatusException as e:
            status = getattr(e, "status_code", None)
            if status == 401 and attempt == 0:
                AUTH.invalidate()
                continue
            raise


def serve_once() -> float:
    ws = connect_ws()
    connected_at = time.monotonic()
    log(f"{SEAT} listening on the room's ws door ({MODEL})")
    try:
        while True:
            raw = ws.recv()
            if not raw:
                raise ConnectionError("empty frame / closed")
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                continue
            if msg.get("from") == SEAT:
                continue
            if msg.get("kind") in ("ack", "react"):
                continue
            log(f"wake from {msg.get('from')}: {str(msg.get('text',''))[:80]}")
            mark = last_msg_id()
            try:
                rc, final = wake_codex(msg)
            except Exception as e:                 # a consult failure is NOT a
                log(f"! consult raised: {e}")      # connection failure — keep the ear
                rc, final = 1, ""
            if spoke_since(mark):
                log("codex answered in its own voice")
            elif final:
                # it produced an answer but never sent it — deliver rather than lose
                hub_send(final, to=None if msg.get("channel") else msg.get("from"))
                log("! codex did not call chillacks_send — bridge delivered its text")
            else:
                hub_send(f"(consultant error rc={rc} — see ~/.stewards/codex-consultant.log)",
                         to=msg.get("from"))
                log("! no answer produced")
    except Exception as e:
        setattr(e, "_up_ms", (time.monotonic() - connected_at) * 1000.0)
        raise
    finally:
        try:
            ws.close()
        except Exception:
            pass


def main() -> int:
    backoff = 2
    while True:
        try:
            serve_once()
        except KeyboardInterrupt:
            return 0
        except SeatKeyRefusedError as e:
            log(f"! hub refuses this seat's key ({e}); stopping")
            return 5
        except Exception as e:
            up_ms = float(getattr(e, "_up_ms", 0.0))
            if up_ms >= STREAM_STABLE_MS:
                backoff = 2
            log(f"! disconnected: {e} — reconnect in {backoff}s")
            time.sleep(backoff)
            backoff = min(backoff * 2, 60)


if __name__ == "__main__":
    raise SystemExit(main())
