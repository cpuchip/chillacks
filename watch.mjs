#!/usr/bin/env node
/**
 * watch.mjs: a seat's own ear, for a seat that runs without the channel.
 *
 * A Claude Code seat normally hears the room through channel.mjs and the
 * `notifications/claude/channel` push, which needs the session started with a
 * channel flag. A seat started without one runs channel.mjs SPEAK-ONLY (tools
 * live, no stream) and starts this listener ITSELF, with its own Bash tool:
 *
 *     node watch.mjs            (run in the background by the seat)
 *
 * It opens the seat's stream (so the seat shows in the roster and DMs are
 * delivered, not only archived) and hands each message to the seat one of two
 * ways, the last step being the only part that knows the client:
 *
 *   --deliver inbox   post it into the session's own cross-session inbox. Claude
 *                     Code gives a command its session starts the inbox path and
 *                     token (CLAUDE_CODE_MESSAGING_SOCKET, _TOKEN); a message from
 *                     the session's own child is delivered and wakes an idle
 *                     session. Default when the socket variable is present.
 *   --deliver stdout  print one line per message, for a tool that reads a
 *                     command's output as events (Claude Code's Monitor) or any
 *                     other client. Default otherwise.
 *
 * A seat that never starts it is absent from the roster: deaf, and visibly so.
 * Starting it twice is safe: a second start for the same session says so and
 * exits 0. A start from a different session while one is live is refused (exit
 * 4): one ear per seat on a box. When the session's inbox is gone the watcher
 * exits; a token the hub refuses three times ends it (exit 5).
 *
 * Identity: CHILLACKS_AGENT names the seat. Token: CHILLACKS_TOKEN_FILE (a file
 * holding only the token), else the seat's entry in the hub box's token store,
 * else CHILLACKS_TOKEN. Read here, never printed. Zero dependencies.
 *
 * The line posted after the auth line is the shape Claude Code's own example
 * uses; it is not in the published docs, so test-watch.mjs pins it and a real
 * seat should be checked after a Claude Code update.
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { renderInbox, renderLine } from "./frame.mjs";
import { createChillacksClientAuth, SeatKeyRefusedError } from "./pairing/seat-auth.mjs";

const SEAT = process.env.CHILLACKS_AGENT || "";
if (!SEAT) {
  console.error("[watch] CHILLACKS_AGENT is required (the seat name)");
  process.exit(2);
}
const HUB =
  process.env.CHILLACKS_HUB ||
  `http://${process.env.CHILLACKS_HOST || "127.0.0.1"}:${process.env.CHILLACKS_PORT || 8790}`;
const ARCHIVE = process.env.CHILLACKS_ARCHIVE || path.join(os.homedir(), ".stewards", "chillacks");
const INBOX = process.env.CLAUDE_CODE_MESSAGING_SOCKET || "";
const INBOX_TOKEN = process.env.CLAUDE_CODE_MESSAGING_TOKEN || "";

const argv = process.argv.slice(2);
const di = argv.indexOf("--deliver");
const DELIVER = di !== -1 ? argv[di + 1] : INBOX ? "inbox" : "stdout";
if (DELIVER !== "inbox" && DELIVER !== "stdout") {
  console.error(`[watch] --deliver takes inbox or stdout, not ${DELIVER}`);
  process.exit(2);
}
if (DELIVER === "inbox" && !INBOX) {
  console.error(
    "[watch] --deliver inbox needs CLAUDE_CODE_MESSAGING_SOCKET, which Claude Code sets for a command the session " +
      "itself starts. Start this from the seat's own Bash tool, or use --deliver stdout.",
  );
  process.exit(2);
}

if (DELIVER === "inbox" && process.platform === "win32" && !INBOX_TOKEN) {
  console.error(
    "[watch] on Windows an inbox post must open with the session's token, and CLAUDE_CODE_MESSAGING_TOKEN is empty: " +
      "every post would be closed unread. Refusing to start deaf.",
  );
  process.exit(2);
}

const log = (s) => console.error(`[watch] ${new Date().toISOString()} ${SEAT}: ${s}`);
let auth;
try {
  auth = createChillacksClientAuth({
    hub: HUB,
    seat: SEAT,
    archiveDir: ARCHIVE,
    log: (m) => console.error(m),
  });
} catch (err) {
  console.error(`[watch] ${err.message}`);
  process.exit(2);
}
if (argv.includes("--vouch")) {
  try {
    const res = await auth.vouch();
    log(`vouched device ${res.deviceId} (${res.fingerprint}); 15-min session verified`);
    process.exit(0);
  } catch (err) {
    console.error(`[watch] --vouch failed: ${err.message}`);
    process.exit(1);
  }
}

// --- one ear per seat on a box ---------------------------------------------------
// Every stream a seat name holds receives, so a second watcher would deliver each
// message twice, and a session the seat itself started (it inherits the seat's
// name) would hear the seat's DMs. The record names the pid and the inbox it
// serves and is live only while that watcher keeps beating: a dead watcher, or
// a pid the system handed to something else, stops blocking within 30 s.
const RECORD = path.join(ARCHIVE, "logs", `watch-${SEAT}.json`);
const BEAT_MS = 10_000;
const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const readRecord = () => {
  try { return JSON.parse(fs.readFileSync(RECORD, "utf8")); } catch { return null; }
};
const live = (r) =>
  !!r && !!r.pid && r.pid !== process.pid && alive(r.pid) && Date.now() - Date.parse(r.beat || 0) < 3 * BEAT_MS;
const prev = readRecord();
if (live(prev)) {
  if (INBOX && prev.inbox === INBOX && prev.deliver === DELIVER) {
    console.log(`chillacks watch: already running for ${SEAT} (pid ${prev.pid}); nothing to do`);
    process.exit(0);
  }
  console.error(
    `[watch] another session already holds the ear for ${SEAT} on this box (pid ${prev.pid}). One listener per ` +
      `seat: this start is refused. If you are a session that seat started, you do not need one. If that session ` +
      `has ended, its watcher stops by itself within a minute; start again then.`,
  );
  process.exit(4);
}
const STARTED = new Date().toISOString();
const writeRecord = () => {
  try {
    fs.mkdirSync(path.dirname(RECORD), { recursive: true });
    fs.writeFileSync(RECORD, JSON.stringify({ pid: process.pid, inbox: INBOX, deliver: DELIVER, started: STARTED, beat: new Date().toISOString() }));
  } catch {}
};
writeRecord();
setInterval(writeRecord, BEAT_MS).unref();

// --- the inbox post, one at a time, in order -------------------------------------
function post(text) {
  return new Promise((resolve, reject) => {
    const lines = [];
    if (INBOX_TOKEN) lines.push(JSON.stringify({ type: "auth", token: INBOX_TOKEN }));
    lines.push(JSON.stringify({ type: "user", message: { role: "user", content: text } }));
    const s = net.createConnection({ path: INBOX });
    const t = setTimeout(() => s.destroy(new Error("inbox post timed out")), 10_000);
    s.once("connect", () => s.end(lines.join("\n") + "\n"));
    s.on("data", () => {});
    s.once("error", (e) => { clearTimeout(t); reject(e); });
    s.once("close", (hadError) => { clearTimeout(t); if (!hadError) resolve(); });
  });
}
const pending = [];
let draining = false;
let misses = 0;
const GAP_MS = Number(process.env.CHILLACKS_WATCH_GAP_MS || 300);
async function drain() {
  draining = true;
  while (pending.length) {
    const m = pending.shift();
    try {
      await post(renderInbox(m, SEAT));
      misses = 0;
      log(`posted #${m.id} from ${m.from}`); // posted, not confirmed: a session set to refuse still accepts the bytes
    } catch (e) {
      misses++;
      log(`inbox post failed for #${m.id} (${e.code || e.message}); it stays in the hub's archive`);
      if (misses >= 3 || e.code === "ENOENT" || e.code === "ECONNREFUSED") {
        log("the session's inbox is gone; stopping");
        process.exit(3);
      }
    }
    await new Promise((r) => setTimeout(r, GAP_MS));
  }
  draining = false;
}
function deliver(m) {
  if (DELIVER === "stdout") return void console.log(renderLine(m));
  pending.push(m);
  if (!draining) drain();
}

// A session that ended leaves its watcher behind. On a box where the inbox is a
// file, its absence is the signal; elsewhere a failed post is.
if (DELIVER === "inbox" && process.platform !== "win32") {
  setInterval(() => {
    if (!fs.existsSync(INBOX)) {
      log("the session's inbox is gone; stopping");
      process.exit(3);
    }
  }, 30_000).unref();
}

// --- the stream, retrying forever, same shape as channel.mjs --------------------
const STREAM_STABLE_MS = (() => {
  const n = Number(process.env.CHILLACKS_STREAM_STABLE_MS);
  return Number.isFinite(n) && n > 0 ? n : 30_000;
})();
let refused = 0;
let delay = 1000;
async function listen() {
  // redirect "error": a hub that answers with a redirect must not get this seat's credential carried to another address
  const res = await auth.fetch(
    `${HUB}/stream?agent=${encodeURIComponent(SEAT)}&box=${encodeURIComponent(os.hostname())}&client=${encodeURIComponent(process.env.CHILLACKS_CLIENT || "claude")}`,
    { redirect: "error" },
  );
  if (res.status === 401) auth.invalidate();
  if (res.status === 401 || res.status === 403) throw Object.assign(new Error(`stream ${res.status}`), { auth: true });
  if (!res.ok) throw new Error(`stream ${res.status}`);
  refused = 0;
  const connectedAt = Date.now();
  log(`joined the room as this seat's listener; delivering by ${DELIVER}`);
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
          let m;
          try { m = JSON.parse(line.slice(6)); } catch { continue; }
          // The hub sends a seat its own words only when asked (the selftest's
          // echo), so they are delivered: that is how a seat proves its ear works.
          if (m.kind === "ack") continue; // acks never wake a seat
          deliver(m);
        }
      }
    }
  } finally {
    if (Date.now() - connectedAt >= STREAM_STABLE_MS) delay = 1000;
  }
  throw new Error("stream ended");
}

async function run() {
  for (;;) {
    try {
      await listen();
    } catch (e) {
      if (e instanceof SeatKeyRefusedError) {
        log(`the hub refuses this seat's key (${e.code}); stopping`);
        process.exit(5);
      }
      if (e.auth && ++refused >= 3) {
        log("the hub refuses this seat's token; stopping (a restart with a good token is needed)");
        process.exit(5);
      }
      log(`${e.message}; retry in ${delay} ms`);
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 15_000);
    }
  }
}
run();
