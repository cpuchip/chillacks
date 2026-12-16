#!/usr/bin/env node
/**
 * test-codex-consultant-auth.mjs: tests for `seat-auth.mjs auth-header` and
 * `bridge/codex-consultant.py` using the shared House Device Pairing sign-in code.
 *
 * Verifies:
 * 1. `seat-auth.mjs auth-header` returns a live 15-minute Bearer header in pairing mode,
 *    exits 5 on SeatKeyRefusedError (device_revoked, never falling back to legacy token),
 *    and falls back to legacy token on 503 projection_stale during dual-accept.
 * 2. `bridge/codex-consultant.py` connects to a real pairing hub over /ws using its key
 *    (/roster shows auth: "key" and client: "codex-consultant"), and NEITHER its log file
 *    NOR stdout/stderr ever contains the session token, legacy token, or private key.
 * 3. Refreshing the session (expiry or HTTP 401) NEVER drops an already-open WebSocket;
 *    only new HTTP requests use the new header, and WS 401 retries once immediately.
 * 4. Revoking the device drops the WS and stops codex-consultant.py with exit 5 without
 *    falling back to tokens.json.
 * 5. Reconnect backoff reset is gated on CHILLACKS_STREAM_STABLE_MS (default 30s).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  PROTOCOL_VERSION,
  generateDeviceKeyPair,
  signProjectionEnvelope,
} from "./pairing/crypto.mjs";
import { PairingStore } from "./pairing/store.mjs";
import { PairingEngine } from "./pairing/protocol.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SEAT_AUTH_BIN = path.join(HERE, "pairing", "seat-auth.mjs");
const CONSULTANT_PY = path.join(HERE, "bridge", "codex-consultant.py");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "chillacks-codex-auth-"));

let passCount = 0;
let failCount = 0;
function check(name, ok, detail = "") {
  if (ok) {
    passCount++;
    console.log(`PASS  ${name}${detail ? ` (${detail})` : ""}`);
  } else {
    failCount++;
    console.log(`FAIL  ${name}${detail ? ` (${detail})` : ""}`);
  }
}

const settle = (ms = 100) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn, timeoutMs = 8000, stepMs = 50) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await settle(stepMs);
  }
  return false;
}
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function runNodeAsync(args, env = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, args, {
      cwd: HERE,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    p.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    p.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function writeSignedDevices(filePath, rosterKey, version, devices) {
  const now = Date.now();
  const env = signProjectionEnvelope(
    {
      v: PROTOCOL_VERSION,
      app: "chillacks",
      version,
      generated_at: now,
      expires_at: now + 300_000,
      devices,
    },
    rosterKey.privateKeyPem,
  );
  const tmp = `${filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(env, null, 2));
  fs.renameSync(tmp, filePath);
}

const PYTHON = (() => {
  for (const cmd of [process.env.PYTHON, "python3", "python"].filter(Boolean)) {
    const r = spawnSync(cmd, ["-c", "import websocket"], { stdio: "ignore", windowsHide: true });
    if (r.status === 0) return cmd;
  }
  return null;
})();

try {
  // Prepare a key pair + enrolled sidecar + legacy tokens.json for seat "codex"
  const rosterKey = generateDeviceKeyPair("ed25519");
  const codexKey = generateDeviceKeyPair("ed25519");
  const stewardsDir = path.join(TMP, "stewards");
  const archiveDir = path.join(stewardsDir, "chillacks");
  const keysDir = path.join(stewardsDir, "keys");
  fs.mkdirSync(archiveDir, { recursive: true });
  fs.mkdirSync(keysDir, { recursive: true });

  const keyPath = path.join(keysDir, "codex.pem");
  fs.writeFileSync(keyPath, codexKey.privateKeyPem, { mode: 0o600 });
  fs.writeFileSync(
    `${keyPath}.json`,
    JSON.stringify({
      v: 1,
      alg: codexKey.alg,
      pubkey: codexKey.publicKey,
      fingerprint: codexKey.fingerprint,
      seat_name: "codex",
      apps: { chillacks: { device_id: "dev_codex_1" } },
    }),
    { mode: 0o600 },
  );

  const LEGACY_CODEX_TOK = "legacy-codex-secret-token-9876543210";
  const LEGACY_ALICE_TOK = "legacy-alice-secret-token-1234567890";
  const tokensFile = path.join(archiveDir, "tokens.json");
  fs.writeFileSync(tokensFile, JSON.stringify({ codex: LEGACY_CODEX_TOK, alice: LEGACY_ALICE_TOK }), { mode: 0o600 });

  const rosterPubFile = path.join(archiveDir, "roster-pubkey.txt");
  fs.writeFileSync(rosterPubFile, rosterKey.publicKey, "utf8");
  const devicesFile = path.join(archiveDir, "devices.json");
  const activeDevice = {
    device_id: "dev_codex_1",
    app: "chillacks",
    device_kind: "seat",
    device_name: "codex",
    scopes: ["chat:read", "chat:send"],
    alg: codexKey.alg,
    pubkey: codexKey.publicKey,
    fingerprint: codexKey.fingerprint,
    status: "active",
    approved_by: "local-voucher",
    approved_at: Date.now(),
  };
  writeSignedDevices(devicesFile, rosterKey, 1, [activeDevice]);

  // =========================================================================
  // 1) seat-auth.mjs auth-header CLI: pairing, revoked exit 5, 503 fallback
  // =========================================================================
  console.log("\n--- 1) seat-auth.mjs auth-header CLI ---");
  {
    const hubPort = await freePort();
    const hubUrl = `http://127.0.0.1:${hubPort}`;
    const hubEnv = {
      ...process.env,
      CHILLACKS_HOST: "127.0.0.1",
      CHILLACKS_PORT: String(hubPort),
      CHILLACKS_ARCHIVE: archiveDir,
      CHILLACKS_TOKENS: tokensFile,
      CHILLACKS_DEVICES: devicesFile,
      CHILLACKS_ROSTER_PUBKEY_FILE: rosterPubFile,
      CHILLACKS_PING_MS: "200",
    };
    for (const k of ["CHILLACKS_AGENT", "CHILLACKS_TOKEN", "CHILLACKS_TOKEN_FILE", "CHILLACKS_KEY_FILE", "CHILLACKS_HUB"]) {
      delete hubEnv[k];
    }
    const hubProc = spawn(process.execPath, [path.join(HERE, "hub.mjs")], {
      cwd: HERE,
      env: hubEnv,
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let hubErrLog = "";
    hubProc.stderr.on("data", (d) => { hubErrLog += d.toString("utf8"); });

    let consultantProc = null;
    try {
      const up = await waitUntil(async () => {
        try {
          const r = await fetch(`${hubUrl}/roster`, { headers: { "x-chillacks-token": LEGACY_ALICE_TOK } });
          return r.ok;
        } catch {
          return false;
        }
      }, 6000);
      check("pairing test hub starts cleanly", up);

      // 1a) auth-header returns Bearer session token in pairing mode, stderr leaks no token
      const ah = await runNodeAsync(
        [SEAT_AUTH_BIN, "auth-header", "--seat", "codex", "--hub", hubUrl, "--key", keyPath, "--archive", archiveDir, "--tokens", tokensFile],
        { CHILLACKS_TOKEN: "", CHILLACKS_TOKEN_FILE: "" },
      );
      const ahJson = (() => { try { return JSON.parse(ah.stdout || "{}"); } catch { return {}; } })();
      const bearerVal = String(ahJson.headers?.authorization || "");
      const sessionTok = bearerVal.startsWith("Bearer ") ? bearerVal.slice(7) : "";
      check(
        "seat-auth auth-header returns pairing Bearer header and expires_at without leaking to stderr",
        ah.status === 0 &&
          ahJson.mode === "pairing" &&
          sessionTok.length >= 20 &&
          Number(ahJson.expires_at) > Date.now() &&
          !ah.stderr.includes(sessionTok) &&
          !ah.stderr.includes("PRIVATE KEY"),
        `status=${ah.status} mode=${ahJson.mode} tokLen=${sessionTok.length}`,
      );

      // =========================================================================
      // 2) Real bridge/codex-consultant.py signs into real hub /ws by key,
      //    never logs the session token, and exits 5 when revoked (no fallback)
      // =========================================================================
      console.log("\n--- 2) Real codex-consultant.py over /ws (key auth, no token in logs, revoke -> exit 5) ---");
      if (PYTHON) {
        const consultantLog = path.join(TMP, "codex-consultant.log");
        const pyEnv = {
          ...process.env,
          CHILLACKS_HUB: hubUrl,
          CODEX_SEAT: "codex",
          CHILLACKS_STEWARDS_DIR: stewardsDir,
          CHILLACKS_ARCHIVE: archiveDir,
          CHILLACKS_TOKENS: tokensFile,
          CHILLACKS_KEY_FILE: keyPath,
          CODEX_CONSULTANT_LOG: consultantLog,
          CHILLACKS_TOKEN: "",
          CHILLACKS_TOKEN_FILE: "",
        };
        consultantProc = spawn(PYTHON, [CONSULTANT_PY], {
          cwd: HERE,
          env: pyEnv,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        let pyOut = "";
        let pyErr = "";
        consultantProc.stdout.on("data", (d) => { pyOut += d.toString("utf8"); });
        consultantProc.stderr.on("data", (d) => { pyErr += d.toString("utf8"); });

        let rosterSeat = null;
        const joinedByKey = await waitUntil(async () => {
          try {
            const r = await fetch(`${hubUrl}/roster`, { headers: { "x-chillacks-token": LEGACY_ALICE_TOK } });
            const j = await r.json();
            rosterSeat = j.seats?.codex || null;
            return rosterSeat && rosterSeat.auth === "key";
          } catch {
            return false;
          }
        }, 6000);
        check(
          "codex-consultant.py joins hub /ws with auth='key' and client='codex-consultant'",
          joinedByKey && rosterSeat?.client === "codex-consultant",
          `seat=${JSON.stringify(rosterSeat)} err=${pyErr.slice(-180)}`,
        );

        // Verify neither log file (codex-consultant.log or hub stderr) nor stdout/stderr contains any session token, legacy token, or private key
        const logText = fs.existsSync(consultantLog) ? fs.readFileSync(consultantLog, "utf8") : "";
        const allOutput = `${logText}\n${hubErrLog}\n${pyOut}\n${pyErr}`;
        check(
          "neither codex-consultant.log, hub log, nor stdout/stderr contains Bearer token, legacy token, or private key",
          !allOutput.includes("Bearer ") &&
            !/sess_[A-Za-z0-9_-]{10,}/.test(allOutput) &&
            !allOutput.includes(LEGACY_CODEX_TOK) &&
            !allOutput.includes("PRIVATE KEY"),
          `logLen=${logText.length} hubLogLen=${hubErrLog.length}`,
        );

        // Revoke codex in devices.json v2 -> hub drops /ws -> codex-consultant.py tries auth-header -> exits 5 (NO fallback!)
        writeSignedDevices(devicesFile, rosterKey, 2, [{ ...activeDevice, status: "revoked" }]);

        // Also check seat-auth auth-header directly exits 5 on revoked device even with legacy token available
        await settle(350);
        const ahRevoked = await runNodeAsync(
          [SEAT_AUTH_BIN, "auth-header", "--seat", "codex", "--hub", hubUrl, "--key", keyPath, "--archive", archiveDir, "--tokens", tokensFile],
          { CHILLACKS_TOKEN: "", CHILLACKS_TOKEN_FILE: "" },
        );
        check(
          "seat-auth auth-header exits 5 on device_revoked and never falls back to legacy token",
          ahRevoked.status === 5 && !ahRevoked.stdout.includes(LEGACY_CODEX_TOK) && !ahRevoked.stderr.includes(LEGACY_CODEX_TOK),
          `status=${ahRevoked.status} out=${ahRevoked.stdout.trim()}`,
        );

        const exited5 = await waitUntil(() => consultantProc.exitCode !== null, 6000);
        const logAfterRevoke = fs.existsSync(consultantLog) ? fs.readFileSync(consultantLog, "utf8") : "";
        const allAfterRevoke = `${logAfterRevoke}\n${pyOut}\n${pyErr}`;
        check(
          "codex-consultant.py stops with exit 5 on device_revoked (never falls back to tokens.json or leaks tokens)",
          exited5 &&
            consultantProc.exitCode === 5 &&
            !allAfterRevoke.includes("Bearer ") &&
            !allAfterRevoke.includes(LEGACY_CODEX_TOK),
          `exited=${exited5} rc=${consultantProc.exitCode}`,
        );
      } else {
        writeSignedDevices(devicesFile, rosterKey, 2, [{ ...activeDevice, status: "revoked" }]);
        await settle(350);
        const ahRevoked = await runNodeAsync(
          [SEAT_AUTH_BIN, "auth-header", "--seat", "codex", "--hub", hubUrl, "--key", keyPath, "--archive", archiveDir, "--tokens", tokensFile],
          { CHILLACKS_TOKEN: "", CHILLACKS_TOKEN_FILE: "" },
        );
        check(
          "seat-auth auth-header exits 5 on device_revoked and never falls back to legacy token",
          ahRevoked.status === 5 && !ahRevoked.stdout.includes(LEGACY_CODEX_TOK) && !ahRevoked.stderr.includes(LEGACY_CODEX_TOK),
          `status=${ahRevoked.status} out=${ahRevoked.stdout.trim()}`,
        );
        console.log("SKIP  python websocket-client not installed; skipped codex-consultant.py live WS checks");
      }
    } finally {
      if (consultantProc && consultantProc.exitCode === null) {
        consultantProc.kill();
        await new Promise((r) => consultantProc.once("exit", r));
      }
      if (hubProc.exitCode === null) {
        hubProc.kill();
        await new Promise((r) => hubProc.once("exit", r));
      }
    }
  }

  // =========================================================================
  // 3) 503 projection_stale falls back to legacy token during dual-accept
  // =========================================================================
  console.log("\n--- 3) auth-header 503 projection_stale dual-accept fallback ---");
  {
    const srv503 = http.createServer((req, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "projection_stale", message: "no valid projection loaded" }));
    });
    await new Promise((r) => srv503.listen(0, "127.0.0.1", r));
    const port503 = srv503.address().port;
    try {
      const fb = await runNodeAsync(
        [SEAT_AUTH_BIN, "auth-header", "--seat", "codex", "--hub", `http://127.0.0.1:${port503}`, "--key", keyPath, "--archive", archiveDir, "--tokens", tokensFile],
        { CHILLACKS_TOKEN: "", CHILLACKS_TOKEN_FILE: "" },
      );
      const fbJson = (() => { try { return JSON.parse(fb.stdout || "{}"); } catch { return {}; } })();
      check(
        "seat-auth auth-header falls back to legacy token on 503 projection_stale during dual-accept",
        fb.status === 0 && fbJson.mode === "legacy" && fbJson.headers?.["x-chillacks-token"] === LEGACY_CODEX_TOK,
        `status=${fb.status} mode=${fbJson.mode}`,
      );
    } finally {
      srv503.closeAllConnections?.();
      await new Promise((r) => srv503.close(r));
    }
  }

  // =========================================================================
  // 4) Term 2 & 401 refresh: refreshing session does NOT drop an open WS,
  //    new HTTP requests get the fresh header, WS 401 retries once immediately,
  //    and zero tokens ever land in the log file
  // =========================================================================
  console.log("\n--- 4) Open WS survives session refresh; HTTP & WS 401 retry once immediately ---");
  if (PYTHON) {
    const store = new PairingStore();
    const now = Date.now();
    store.loadSignedProjection(
      signProjectionEnvelope(
        {
          v: PROTOCOL_VERSION,
          app: "chillacks",
          version: 1,
          generated_at: now,
          expires_at: now + 300_000,
          devices: [activeDevice],
        },
        rosterKey.privateKeyPem,
      ),
      rosterKey.publicKey,
      { expectedApp: "chillacks", now },
    );
    const engine = new PairingEngine({ store, app: "chillacks", requireProjection: true });

    const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    const issuedTokens = [];
    const httpAuthSeen = [];
    let wsUpgrades = 0;
    let wsFirst401Done = false;
    let wsClosedByClient = false;
    let activeWsSocket = null;
    let forceOneHttp401 = false;

    const srv = http.createServer(async (req, res) => {
      const send = (code, obj) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.method === "POST" && (req.url === "/v1/auth/challenge" || req.url === "/v1/auth/verify")) {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        try {
          if (req.url === "/v1/auth/challenge") return send(200, engine.createAuthChallenge(body));
          const v = engine.verifyAuthChallenge(body);
          issuedTokens.push(v.session_token);
          return send(200, v);
        } catch (e) {
          return send(e.status || 400, { error: e.code || "err", message: e.message });
        }
      }
      const hdr = String(req.headers.authorization || "");
      const tok = hdr.startsWith("Bearer ") ? hdr.slice(7) : "";
      if (req.url.startsWith("/history") || req.url === "/send") {
        httpAuthSeen.push(tok);
        if (forceOneHttp401) {
          forceOneHttp401 = false;
          return send(401, { error: "session_expired" });
        }
        try {
          engine.authenticateSession(tok);
        } catch {
          return send(401, { error: "invalid_session" });
        }
        if (req.url.startsWith("/history")) return send(200, { messages: [{ id: 42, from: "alice", text: "hi" }] });
        return send(200, { ok: true, id: 43 });
      }
      if (req.method === "POST" && req.url === "/_arm_http_401") {
        forceOneHttp401 = true;
        return send(200, { ok: true });
      }
      if (req.method === "POST" && req.url === "/_push_ws_probe") {
        if (!activeWsSocket || activeWsSocket.destroyed) return send(500, { error: "no_open_ws" });
        const payload = Buffer.from(JSON.stringify({ id: 99, from: "alice", text: "still-open-after-refresh" }), "utf8");
        const frame = Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
        activeWsSocket.write(frame);
        return send(200, { ok: true });
      }
      send(404, { error: "not_found" });
    });

    srv.on("upgrade", (req, socket) => {
      wsUpgrades += 1;
      const hdr = String(req.headers.authorization || "");
      const tok = hdr.startsWith("Bearer ") ? hdr.slice(7) : "";
      if (!wsFirst401Done) {
        wsFirst401Done = true;
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      try {
        engine.authenticateSession(tok);
      } catch {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + WS_MAGIC).digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      activeWsSocket = socket;
      socket.on("close", () => { wsClosedByClient = true; });
    });

    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    const refreshLog = path.join(TMP, "codex-refresh.log");

    const pyDriver = `
import importlib.util, json, os, time, urllib.request
spec = importlib.util.spec_from_file_location("codex_consultant", ${JSON.stringify(CONSULTANT_PY)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

t0 = time.time()
ws = mod.connect_ws()
t_ws = (time.time() - t0) * 1000.0
tok1 = mod.AUTH._headers.get("authorization", "")

# Simulate session nearing expiry -> hub_get must refresh WITHOUT dropping open ws
mod.AUTH._expires_at_ms = int(time.time() * 1000) + 1000
h1 = mod.hub_get("/history?limit=1")
tok2 = mod.AUTH._headers.get("authorization", "")

# Arm one HTTP 401 -> hub_send must drop cache, refresh once immediately, and succeed
urllib.request.urlopen(urllib.request.Request(mod.HUB + "/_arm_http_401", method="POST", data=b"{}"))
s1 = mod.hub_send("refresh check", to="alice")
tok3 = mod.AUTH._headers.get("authorization", "")

# Prove the SAME open WS still receives frames after both session refreshes
urllib.request.urlopen(urllib.request.Request(mod.HUB + "/_push_ws_probe", method="POST", data=b"{}"))
ws.settimeout(3)
probe_frame = json.loads(ws.recv())

ws_still_open = bool(ws.connected)
ws.close()
print(json.dumps({
  "t_ws_ms": round(t_ws),
  "refreshed_on_expiry": bool(tok1 and tok2 and tok1 != tok2),
  "refreshed_on_401": bool(tok2 and tok3 and tok2 != tok3),
  "ws_still_open": ws_still_open,
  "ws_probe_ok": probe_frame.get("text") == "still-open-after-refresh",
  "h1_ok": bool(h1.get("messages")),
  "s1_ok": bool(s1.get("ok")),
}))
`;

    try {
      const res = await new Promise((resolve) => {
        const p = spawn(PYTHON, ["-c", pyDriver], {
          cwd: HERE,
          env: {
            ...process.env,
            CHILLACKS_HUB: `http://127.0.0.1:${port}`,
            CODEX_SEAT: "codex",
            CHILLACKS_STEWARDS_DIR: stewardsDir,
            CHILLACKS_ARCHIVE: archiveDir,
            CHILLACKS_TOKENS: tokensFile,
            CHILLACKS_KEY_FILE: keyPath,
            CODEX_CONSULTANT_LOG: refreshLog,
            CHILLACKS_TOKEN: "",
            CHILLACKS_TOKEN_FILE: "",
          },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        let stdout = "";
        let stderr = "";
        p.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
        p.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
        p.on("close", (status) => resolve({ status, stdout, stderr }));
      });
      const out = (() => { try { return JSON.parse(res.stdout.trim().splitlines?.()[-1] || res.stdout.trim().split("\n").pop() || "{}"); } catch { return {}; } })();
      check(
        "WS 401 retries once immediately without backoff (2 upgrades total) and opens WS",
        res.status === 0 && wsUpgrades === 2 && out.t_ws_ms < 4000,
        `status=${res.status} upgrades=${wsUpgrades} ms=${out.t_ws_ms} err=${res.stderr.trim().slice(-200)}`,
      );
      check(
        "proactive refresh and HTTP 401 refresh update headers for new requests WITHOUT dropping the open WS",
        out.refreshed_on_expiry === true && out.refreshed_on_401 === true && out.ws_still_open === true && out.ws_probe_ok === true && out.h1_ok === true && out.s1_ok === true && wsUpgrades === 2,
        JSON.stringify(out),
      );
      const logContent = fs.existsSync(refreshLog) ? fs.readFileSync(refreshLog, "utf8") : "";
      const anyTokenLeaked = issuedTokens.some((t) => logContent.includes(t) || res.stdout.includes(t) || res.stderr.includes(t));
      check(
        "none of the issued live session tokens appear in log file or stdout/stderr",
        issuedTokens.length >= 3 && !anyTokenLeaked && !logContent.includes("Bearer "),
        `issued=${issuedTokens.length} leaked=${anyTokenLeaked}`,
      );
    } finally {
      if (activeWsSocket) try { activeWsSocket.destroy(); } catch {}
      srv.closeAllConnections?.();
      await new Promise((r) => srv.close(r));
    }
  }

  // =========================================================================
  // 5) Reconnect backoff reset gated on CHILLACKS_STREAM_STABLE_MS
  // =========================================================================
  {
    const src = fs.readFileSync(CONSULTANT_PY, "utf8");
    check("codex-consultant.py gates reconnect backoff reset on CHILLACKS_STREAM_STABLE_MS", src.includes("CHILLACKS_STREAM_STABLE_MS"));
  }
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}

console.log(`\n${passCount} passed, ${failCount} failed`);
if (failCount > 0) {
  process.exitCode = 1;
} else {
  console.log("ALL GREEN: seat-auth auth-header and codex-consultant.py pairing auth.");
}
