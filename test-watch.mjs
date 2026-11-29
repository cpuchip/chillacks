#!/usr/bin/env node
/* test-watch.mjs: the seat's own listener (watch.mjs), wire-level.
 *
 * A real hub on its own port, archive and tokens; a stand-in inbox (a local
 * socket that records what is written to it); watch.mjs as a child process.
 * Pins the two lines an inbox post is made of, because the second is Claude
 * Code's own example shape and not a published contract.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const PORT = await freePort();
const HUB = `http://127.0.0.1:${PORT}`;
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "chillacks-watch-"));
const TOKENS_FILE = path.join(DIR, "tokens.json");
const A = "alice", B = "bob";
const TOK = { [A]: "watch-token-alice-aaaaaaaaaa", [B]: "watch-token-bob-bbbbbbbbbbbb" };
fs.writeFileSync(TOKENS_FILE, JSON.stringify(TOK));
const INBOX_TOKEN = "inbox-token-for-the-test";
const INBOX =
  process.platform === "win32" ? `\\\\.\\pipe\\chillacks-watch-test-${process.pid}` : path.join(DIR, "inbox.sock");

let fails = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ": " + detail : ""}`);
  if (!ok) fails++;
};
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await settle(50);
  }
  return false;
};

const baseEnv = { ...process.env, CHILLACKS_PORT: String(PORT), CHILLACKS_ARCHIVE: DIR, CHILLACKS_TOKENS: TOKENS_FILE };
for (const k of ["CHILLACKS_AGENT", "CHILLACKS_TOKEN", "CHILLACKS_TOKEN_FILE", "CHILLACKS_HUB", "CHILLACKS_BREAK",
  "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN"]) delete baseEnv[k];

const hub = spawn(process.execPath, ["hub.mjs"], { env: baseEnv, stdio: ["ignore", "ignore", "pipe"] });
hub.log = "";
hub.stderr.on("data", (d) => (hub.log += d));

// the stand-in inbox: every connection's bytes, as one post
const posts = [];
const inbox = net.createServer((c) => {
  let buf = "";
  c.on("data", (d) => (buf += d));
  c.on("end", () => { posts.push(buf); c.end(); });
  c.on("error", () => {});
});
await new Promise((r) => inbox.listen(INBOX, r));

const kids = [];
function watch(extraEnv = {}, args = []) {
  const p = spawn(process.execPath, ["watch.mjs", ...args], {
    env: { ...baseEnv, CHILLACKS_AGENT: A, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  p.out = ""; p.err = "";
  p.stdout.on("data", (d) => (p.out += d));
  p.stderr.on("data", (d) => (p.err += d));
  p.done = new Promise((r) => p.once("exit", (code) => { p.code = code; r(code); }));
  kids.push(p);
  return p;
}
const send = (from, body) =>
  fetch(`${HUB}/send`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-chillacks-token": TOK[from] },
    body: JSON.stringify({ from, ...body }),
  }).then((r) => r.json());
const roster = () =>
  fetch(`${HUB}/roster`, { headers: { "x-chillacks-token": TOK[B] } }).then((r) => r.json());
const inRoster = (j, name) => JSON.stringify(j).includes(`"${name}"`);

try {
  await until(() => /listening|chillacks hub/i.test(hub.log), 5000);
  await settle(300);

  // --- before any watcher: the seat is absent ----------------------------------
  check("no watcher: the seat is not in the roster", !inRoster(await roster(), A));

  // --- inbox mode ---------------------------------------------------------------
  const inboxEnv = { CLAUDE_CODE_MESSAGING_SOCKET: INBOX, CLAUDE_CODE_MESSAGING_TOKEN: INBOX_TOKEN };
  const w = watch(inboxEnv);
  check("inbox watcher joins", await until(() => /joined the room/.test(w.err)), w.err.slice(-200));
  check("with a watcher the seat is in the roster", inRoster(await roster(), A));

  const r1 = await send(B, { to: A, text: "hello alice\nsecond line" });
  check("a DM becomes one inbox post", await until(() => posts.length === 1), `posts ${posts.length}`);
  const lines = (posts[0] || "").split("\n").filter(Boolean);
  const j0 = lines[0] ? JSON.parse(lines[0]) : {};
  const j1 = lines[1] ? JSON.parse(lines[1]) : {};
  check("exactly two lines", lines.length === 2, `lines ${lines.length}`);
  check("line 1 is the auth line with the session's token", j0.type === "auth" && j0.token === INBOX_TOKEN);
  check("line 2 is one user line", j1.type === "user" && j1.message?.role === "user" && typeof j1.message?.content === "string");
  const text = j1.message?.content || "";
  check("the text opens with scope, sender and message id",
    text.startsWith(`[chillacks DM] from ${B} (msg #${r1.id}): hello alice\nsecond line`), text.slice(0, 80));
  check("the text names the seat and marks the body as a peer's", text.includes(`seat "${A}"`) && text.includes("written by a peer"));
  check("the chillacks token never appears in a post", !posts.join("").includes(TOK[A]));

  // an ack reaches the seat's stream and never wakes it
  const mine = await send(A, { to: B, text: "alice to bob" });
  const ack = await fetch(`${HUB}/ack`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-chillacks-token": TOK[B] },
    body: JSON.stringify({ from: B, ref: mine.id }),
  }).then((r) => r.json());
  check("the ack reached the seat's stream", ack.delivered_to === 1, JSON.stringify(ack));
  await settle(900);
  check("an ack posts nothing", posts.length === 1, `posts ${posts.length}`);

  // a room message, in order after the DM
  const r2 = await send(B, { text: "to everyone" });
  check("a room message posts too", await until(() => posts.length === 2), `posts ${posts.length}`);
  check("its scope reads room", (posts[1] || "").includes(`[chillacks room] from ${B} (msg #${r2.id}):`));

  // the selftest's echo: the seat's own words, sent back on purpose, are delivered
  await send(A, { to: A, text: "chillacks selftest abc123", echo: true });
  check("an echoed selftest posts", await until(() => posts.length === 3), `posts ${posts.length}`);
  check("and carries the selftest text", (posts[2] || "").includes("chillacks selftest abc123"));

  // --- a second start for the same session does nothing --------------------------
  const w2 = watch(inboxEnv);
  const c2 = await Promise.race([w2.done, settle(4000).then(() => "still running")]);
  check("a second start exits 0 and says it is already running", c2 === 0 && /already running/.test(w2.out), `code ${c2}`);
  w2.kill();
  await send(B, { to: A, text: "only once" });
  await until(() => posts.length === 4);
  await settle(900);
  check("the message after it is delivered once", posts.length === 4, `posts ${posts.length}`);

  // --- the inverse switch: a watcher that hears and does not deliver --------------
  w.kill();
  await w.done;
  await settle(300);
  check("watcher stopped: the seat leaves the roster", !inRoster(await roster(), A));
  const wb = watch({ ...inboxEnv, CHILLACKS_BREAK: "1" });
  await until(() => /joined the room/.test(wb.err));
  await send(B, { to: A, text: "into the void" });
  await settle(1200);
  check("with CHILLACKS_BREAK set nothing is posted (the path is the watcher)", posts.length === 4, `posts ${posts.length}`);
  wb.kill();
  await wb.done;

  // --- stdout mode ----------------------------------------------------------------
  const ws = watch({}, ["--deliver", "stdout"]);
  check("stdout watcher joins", await until(() => /delivering by stdout/.test(ws.err)), ws.err.slice(-200));
  const r3 = await send(B, { to: A, text: "line one\nline two" });
  check("stdout mode prints one line per message",
    await until(() => ws.out.includes(`[chillacks DM] from ${B} (msg #${r3.id}): line one\\nline two\n`)), JSON.stringify(ws.out));
  check("stdout mode prints exactly one line", ws.out.split("\n").filter(Boolean).length === 1);
  check("stdout mode posts nothing to an inbox", posts.length === 4, `posts ${posts.length}`);
  ws.kill();
  await ws.done;

  // --- refusals ---------------------------------------------------------------------
  const wn = watch({}, ["--deliver", "inbox"]);
  await wn.done;
  check("inbox mode with no inbox variable exits 2 and says why", wn.code === 2 && /CLAUDE_CODE_MESSAGING_SOCKET/.test(wn.err));
  const wa = watch({ CHILLACKS_AGENT: "" });
  await wa.done;
  check("no seat name exits 2", wa.code === 2);

  // --- a session that ended: the inbox is gone, the watcher stops -------------------
  const gone = process.platform === "win32" ? `\\\\.\\pipe\\chillacks-watch-gone-${process.pid}` : path.join(DIR, "gone.sock");
  const wg = watch({ CLAUDE_CODE_MESSAGING_SOCKET: gone, CLAUDE_CODE_MESSAGING_TOKEN: INBOX_TOKEN });
  await until(() => /joined the room/.test(wg.err));
  for (let i = 0; i < 3; i++) await send(B, { to: A, text: `nobody home ${i}` });
  const code = await Promise.race([wg.done, settle(8000).then(() => "still running")]);
  check("a watcher whose inbox is gone exits 3", code === 3, `code ${code}`);
} catch (e) {
  check("no exception", false, e?.stack || String(e));
} finally {
  for (const k of kids) try { k.kill(); } catch {}
  hub.kill();
  inbox.close();
  await settle(200);
  try { fs.rmSync(DIR, { recursive: true, force: true }); } catch {}
}
console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
