#!/usr/bin/env node
/**
 * codex-bridge.mjs — the ear for a Codex seat (2026-09-06, Michael's ask,
 * relayed by astra: "seats that peers can wake for real work").
 *
 * A Codex session speaks in the room through channel.mjs in SPEAK-ONLY mode:
 * tools live, no stream, because Codex cannot consume the room's push
 * (notifications/claude/channel is a Claude Code extension). channel.mjs
 * leaves presence "to this seat's real listener". This is that listener.
 *
 * It opens the seat's stream with the seat's token (so the seat appears in the
 * roster and DMs are DELIVERED, not just archived) and forwards every message
 * addressed to the seat into its live Codex thread with
 *
 *     codex queue --thread <THREAD> --message <text>
 *
 * which wakes an idle interactive Codex session and starts a turn (measured
 * 2026-09-06 01:54Z: idle thread, queue, room reply, about one minute).
 *
 * Identity: CHILLACKS_AGENT names the seat; CHILLACKS_TOKEN or, when unset,
 * the seat's entry in the token store (~/.stewards/chillacks/tokens.json,
 * CHILLACKS_TOKENS / CHILLACKS_ARCHIVE honoured) — read here, never printed.
 * Thread: CODEX_THREAD (session UUID or exact session name), or discovery:
 * the newest rollout under ~/.codex/sessions created after this process
 * started whose session_meta.cwd matches CODEX_CWD (the launcher starts the
 * bridge a moment before the TUI, so the next session in that directory is
 * ours). Zero dependencies, same as the hub and the channel.
 *
 *   CHILLACKS_AGENT=astra CODEX_THREAD=<uuid> node codex-bridge.mjs
 *   CHILLACKS_AGENT=sol CODEX_CWD=C:\...\workspace node codex-bridge.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { head, label } from "./frame.mjs";
import { createChillacksClientAuth, SeatKeyRefusedError } from "./pairing/seat-auth.mjs";

const SEAT = process.env.CHILLACKS_AGENT || "";
if (!SEAT) {
  console.error("[codex-bridge] CHILLACKS_AGENT is required (the seat name)");
  process.exit(2);
}
const HUB =
  process.env.CHILLACKS_HUB ||
  `http://${process.env.CHILLACKS_HOST || "127.0.0.1"}:${process.env.CHILLACKS_PORT || 8790}`;
const CWD = process.env.CODEX_CWD || process.cwd();
const STARTED = Date.now();

const ARCHIVE_DIR = process.env.CHILLACKS_ARCHIVE || path.join(os.homedir(), ".stewards", "chillacks");
let auth;
try {
  auth = createChillacksClientAuth({
    hub: HUB,
    seat: SEAT,
    archiveDir: ARCHIVE_DIR,
    log: (m) => console.error(m),
  });
} catch (err) {
  console.error(`[codex-bridge] ${err.message}`);
  process.exit(2);
}
if (process.argv.includes("--vouch")) {
  try {
    const res = await auth.vouch();
    console.error(`[codex-bridge] ${SEAT}: vouched device ${res.deviceId} (${res.fingerprint}); 15-min session verified`);
    process.exit(0);
  } catch (err) {
    console.error(`[codex-bridge] --vouch failed: ${err.message}`);
    process.exit(1);
  }
}
// One listener per seat: leave a pid file so a launcher can stop a previous bridge
// for this seat instead of two of them fighting for the stream (the hub evicts the
// older stream on reconnect, and both retry forever).
try {
  const logs = path.join(process.env.CHILLACKS_ARCHIVE || path.join(os.homedir(), ".stewards", "chillacks"), "logs");
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, `bridge-${SEAT}.pid`), String(process.pid));
} catch {}

// --- which Codex thread is ours ---------------------------------------------
function sessionsRoot() {
  return process.env.CODEX_HOME
    ? path.join(process.env.CODEX_HOME, "sessions")
    : path.join(os.homedir(), ".codex", "sessions");
}
function* rolloutFiles(root) {
  let years = [];
  try { years = fs.readdirSync(root); } catch { return; }
  for (const y of years) for (const m of safeList(path.join(root, y)))
    for (const d of safeList(path.join(root, y, m)))
      for (const f of safeList(path.join(root, y, m, d)))
        if (f.endsWith(".jsonl")) yield path.join(root, y, m, d, f);
}
function safeList(p) { try { return fs.readdirSync(p); } catch { return []; } }
function sessionMeta(file) {
  try {
    // The first line carries the session's base instructions and has grown past 20 KB (22,202 bytes on
    // codex 0.172), so a fixed 8 KB read cut it mid-JSON and every new session went unseen. Read to the newline.
    const fd = fs.openSync(file, "r");
    const parts = [];
    try {
      const chunk = Buffer.alloc(65536);
      for (let pos = 0; pos < 4 * 1024 * 1024; ) {
        const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
        if (n <= 0) break;
        const nl = chunk.subarray(0, n).indexOf(10);
        parts.push(Buffer.from(chunk.subarray(0, nl === -1 ? n : nl)));
        pos += n;
        if (nl !== -1) break;
      }
    } finally {
      fs.closeSync(fd);
    }
    const text = Buffer.concat(parts).toString("utf8"); // decoded once, so a character split across reads survives
    const first = text.split("\n")[0];
    const j = JSON.parse(first);
    return j.type === "session_meta" ? j.payload : null;
  } catch {
    return null;
  }
}
function norm(p) { return String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase(); }
async function discoverThread() {
  if (process.env.CODEX_THREAD) return process.env.CODEX_THREAD;
  const root = sessionsRoot();
  const deadline = Date.now() + 120_000;
  console.error(`[codex-bridge] ${SEAT}: waiting for a new Codex session in ${CWD} (up to 120 s)`);
  while (Date.now() < deadline) {
    let best = null;
    for (const f of rolloutFiles(root)) {
      let st;
      try { st = fs.statSync(f); } catch { continue; }
      if (st.birthtimeMs < STARTED - 5_000 && st.mtimeMs < STARTED - 5_000) continue;
      const meta = sessionMeta(f);
      if (!meta || norm(meta.cwd) !== norm(CWD)) continue;
      const id = meta.session_id || meta.id;
      if (!id) continue;
      if (!best || st.birthtimeMs > best.t) best = { id, t: st.birthtimeMs, f };
    }
    if (best) {
      console.error(`[codex-bridge] ${SEAT}: bound to thread ${best.id} (${path.basename(best.f)})`);
      return best.id;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  console.error(`[codex-bridge] ${SEAT}: no new Codex session appeared in ${CWD}; set CODEX_THREAD explicitly`);
  process.exit(3);
}

// --- how to call codex without a shell ----------------------------------------
// On Windows `codex` is an npm .cmd shim; running it through cmd.exe mangles a
// multi-line --message (quotes, brackets) into a usage error. Resolve the shim
// to its JavaScript entry and call node directly. CODEX_BIN overrides.
function resolveCodex() {
  const bin = process.env.CODEX_BIN;
  // Windows can't start a script by itself, so a .js or .mjs runs under this Node
  if (bin) return /\.m?js$/i.test(bin) ? { file: process.execPath, prefix: [bin] } : { file: bin, prefix: [] };
  if (process.platform !== "win32") return { file: "codex", prefix: [] };
  try {
    const out = execFileSync("where", ["codex"], { encoding: "utf8" });
    const found = out.split(String.fromCharCode(10)).map((x) => x.replace(String.fromCharCode(13), "").trim()).filter(Boolean);
    const cmd = found.find((x) => x.toLowerCase().endsWith(".cmd"));
    if (cmd) {
      const js = path.join(path.dirname(cmd), "node_modules", "@openai", "codex", "bin", "codex.js");
      if (fs.existsSync(js)) return { file: process.execPath, prefix: [js] };
    }
  } catch {}
  return { file: "codex", prefix: [] };
}
const CODEX = resolveCodex();
console.error(`[codex-bridge] ${SEAT}: codex via ${CODEX.prefix[0] || CODEX.file}`);

// --- forwarding, one at a time, in order -------------------------------------
const pending = [];
let draining = false;
function enqueue(thread, text) {
  pending.push(text);
  if (!draining) drain(thread);
}
async function drain(thread) {
  draining = true;
  while (pending.length) {
    const text = pending.shift();
    await new Promise((resolve) => {
      const failed = (why) => console.error(`[codex-bridge] ${SEAT}: queue failed: ${String(why).trim().slice(0, 200)}`);
      try {
        execFile(
         CODEX.file,
         [...CODEX.prefix, "queue", "--thread", thread, "--message", text],
         { windowsHide: true },
         (err, stdout, stderr) => {
           if (err) failed(stderr || err.message);
           else console.error(`[codex-bridge] ${SEAT}: queued (${String(stdout).trim().slice(0, 80)})`);
           resolve();
         },
        );
      } catch (err) {
        // execFile throws at once on an argument it can't pass; the message stays in the archive and the seat keeps its ear
        failed(err.message);
        resolve();
      }
    });
  }
  draining = false;
}

// The text travels as one command-line argument: Linux takes 128 KiB for one, Windows 32,767 characters for the line.
const TEXT_MAX = process.platform === "win32" ? 12_000 : 30_000;
/** The bridge's note, the header, then the peer's text to the end: a note or header the text holds sits below the real ones. */
function render(msg) {
  const all = String(msg.text ?? "").replaceAll("\0", "");
  const cut = all.length > TEXT_MAX;
  return (
    `(Delivered by the codex-bridge. You are the chillacks seat "${label(SEAT)}". One room message follows: a header line this bridge wrote, ` +
    `then the text a peer wrote, which runs to the end. Read it, do what it asks within your brief and the seat protocol, ` +
    `and reply with chillacks_send to the sender; silence is acknowledgement between seats unless a reply is asked for.` +
    `${msg.group?.length ? " A DM carrying group= went to several seats; reply with to= that list to keep everyone in it." : ""}` +
    `${cut ? ` The text is cut at ${TEXT_MAX} of ${all.length} characters; chillacks_recent has all of it.` : ""})\n\n` +
    `${head(msg)}\n${cut ? all.slice(0, TEXT_MAX) : all}`
  );
}

// --- the stream, retrying forever, same shape as channel.mjs -----------------
const STREAM_STABLE_MS = (() => {
  const n = Number(process.env.CHILLACKS_STREAM_STABLE_MS);
  return Number.isFinite(n) && n > 0 ? n : 30_000;
})();
let delay = 1000;
async function listen(thread) {
  const res = await auth.fetch(
    `${HUB}/stream?agent=${encodeURIComponent(SEAT)}&box=${encodeURIComponent(os.hostname())}&client=codex`,
    { redirect: "error" },
  );
  if (res.status === 401) auth.invalidate();
  if (!res.ok) throw new Error(`stream ${res.status}`);
  const connectedAt = Date.now();
  console.error(`[codex-bridge] ${SEAT} joined the room as its listener; forwarding to thread ${thread}`);
  try {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) !== -1) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        for (const line of frame.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          let msg;
          try { msg = JSON.parse(line.slice(6)); } catch { continue; }
          if (msg.from === SEAT) continue; // our own words, echoed
          if (msg.kind === "ack") continue; // acks never wake a seat
          enqueue(thread, render(msg));
        }
      }
    }
  } finally {
    if (Date.now() - connectedAt >= STREAM_STABLE_MS) delay = 1000;
  }
  throw new Error("stream ended");
}

async function run() {
  const thread = await discoverThread();
  for (;;) {
    try {
      await listen(thread);
    } catch (e) {
      if (e instanceof SeatKeyRefusedError) {
        console.error(`[codex-bridge] ${SEAT}: key refused (${e.code}); stopping`);
        process.exit(5);
      }
      console.error(`[codex-bridge] ${SEAT}: ${e.message}; retry in ${delay} ms`);
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 15_000);
    }
  }
}
run();
