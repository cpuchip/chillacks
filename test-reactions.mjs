#!/usr/bin/env node
/**
 * test-reactions.mjs: end-to-end verification for T382 (portal & hub reactions).
 *
 * Verifies:
 * 1. Hub POST /react {ref, emoji, remove?}: fixed 6-emoji set, archive schema, idempotency
 *    (add twice / remove missing changes nothing), persistence across hub restart, archive sound.
 * 2. Stream isolation: reactions NEVER reach any connected seat's SSE /stream, WebSocket /ws,
 *    or quiet-window digests, while reaching the portal via archive tail (/events & /history).
 * 3. History / unread isolation: reactions are left out of hub /history (chillacks_recent & catch-up),
 *    do not consume live history, do not bump conversation count/last_id/last_ts/unread.
 * 4. Privacy: visibility follows the target message; a bystander cannot react to a DM they are not in
 *    (404, same as unknown id), and portal /history returns reactions only for messages in that page.
 * 5. Legacy acks & MCP tool: default ack and emoji-only ack map to reaction badges; ack with words
 *    stays a chat line; chillacks_react works via channel.mjs / seat-tools.mjs MCP.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "chillacks-react-"));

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
async function waitUntil(fn, timeoutMs = 5000, stepMs = 40) {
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

function readArchiveLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

// Minimal RFC6455 client for verifying /ws receives zero reactions
function openWs(port, token) {
  return new Promise((resolve, reject) => {
    const frames = [];
    const sock = net.createConnection({ host: "127.0.0.1", port });
    const key = crypto.randomBytes(16).toString("base64");
    let upgraded = false;
    let buf = Buffer.alloc(0);
    sock.on("connect", () => {
      sock.write(
        `GET /ws HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\n` +
        `Sec-WebSocket-Version: 13\r\n` +
        `x-chillacks-token: ${token}\r\n\r\n`,
      );
    });
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const head = buf.subarray(0, idx).toString("utf8");
        buf = buf.subarray(idx + 4);
        if (!head.includes(" 101 ")) return reject(new Error(`ws upgrade failed: ${head.split("\r\n")[0]}`));
        upgraded = true;
        resolve({ frames, close: () => { try { sock.destroy(); } catch {} } });
      }
      while (buf.length >= 2) {
        const op = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) break;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) break;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (buf.length < off + len) break;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (op === 1) {
          try { frames.push(JSON.parse(payload.toString("utf8"))); } catch {}
        }
      }
    });
    sock.on("error", reject);
  });
}

const HUB_PORT = await freePort();
const HUB = `http://127.0.0.1:${HUB_PORT}`;
const ARCHIVE_FILE = path.join(DIR, "room.jsonl");
const TOKENS_FILE = path.join(DIR, "tokens.json");
const TOK = {
  alice: "react-tok-alice-1111111111",
  bob: "react-tok-bob-222222222222",
  carol: "react-tok-carol-3333333333",
};
fs.writeFileSync(TOKENS_FILE, JSON.stringify(TOK), { mode: 0o600 });

const hubEnv = {
  ...process.env,
  CHILLACKS_HOST: "127.0.0.1",
  CHILLACKS_PORT: String(HUB_PORT),
  CHILLACKS_ARCHIVE: DIR,
  CHILLACKS_TOKENS: TOKENS_FILE,
};
for (const k of ["CHILLACKS_AGENT", "CHILLACKS_TOKEN", "CHILLACKS_TOKEN_FILE", "CHILLACKS_KEY_FILE", "CHILLACKS_HUB"]) {
  delete hubEnv[k];
}

function startHub() {
  const p = spawn(process.execPath, [path.join(HERE, "hub.mjs")], {
    cwd: HERE,
    env: hubEnv,
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  let log = "";
  p.stderr.on("data", (d) => { log += d.toString("utf8"); });
  return { proc: p, getLog: () => log };
}

async function waitHubUp() {
  return waitUntil(async () => {
    try {
      const r = await fetch(`${HUB}/roster`, { headers: { "x-chillacks-token": TOK.alice } });
      return r.ok;
    } catch {
      return false;
    }
  }, 5000);
}

const postHub = async (who, route, body) => {
  const r = await fetch(`${HUB}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-chillacks-token": TOK[who] },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, ok: r.ok, body: j };
};

let hub = startHub();
let portalServer = null;
let streamAborts = [];
let carolWs = null;
let mcpClient = null;
let mcpTransport = null;

try {
  check("test hub starts cleanly", await waitHubUp());

  // Start real portal pointed at our test hub & archive (owner = alice)
  const { createPortalServer } = await import("./portal.mjs");
  const authPath = path.join(DIR, "portal-auth.json");
  portalServer = createPortalServer({
    hub: HUB,
    me: "alice",
    token: TOK.alice,
    dir: DIR,
    tokensFile: TOKENS_FILE,
    authFile: authPath,
    port: 0,
    host: "127.0.0.1",
    publicUrl: "http://127.0.0.1:0",
    startPresence: false,
    watchArchive: true,
    log: () => {},
  });
  const pAddr = await portalServer.listen();
  const PORTAL = `http://127.0.0.1:${pAddr.port}`;
  portalServer.setPublicUrl?.(PORTAL);
  const code = portalServer.auth.signinCode("alice", { label: "test-owner" });
  const loginRes = await fetch(`${PORTAL}/signin`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: PORTAL },
    body: new URLSearchParams({ code }).toString(),
    redirect: "manual",
  });
  const cookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];
  check("portal owner signs in", loginRes.status === 303 && cookie.startsWith("chillacks_session="));

  // Connect SSE /stream listeners for alice and bob, plus WS /ws for carol, plus portal /events
  function openSse(url, headers) {
    const ctl = new AbortController();
    streamAborts.push(ctl);
    const events = [];
    const ready = (async () => {
      const r = await fetch(url, { headers, signal: ctl.signal });
      if (!r.ok) throw new Error(`sse ${url} -> ${r.status}`);
      (async () => {
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        try {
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
                try { events.push(JSON.parse(line.slice(6))); } catch {}
              }
            }
          }
        } catch {}
      })();
    })();
    return { events, ready };
  }

  const aliceStream = openSse(`${HUB}/stream?agent=alice&client=claude`, { "x-chillacks-token": TOK.alice });
  const bobStream = openSse(`${HUB}/stream?agent=bob&client=claude`, { "x-chillacks-token": TOK.bob });
  const portalEvents = openSse(`${PORTAL}/events`, { cookie });
  await Promise.all([aliceStream.ready, bobStream.ready, portalEvents.ready]);
  carolWs = await openWs(HUB_PORT, TOK.carol);
  await settle(150);

  // Seed messages: #1 #all, #2 DM alice->bob, #3 #ops, #4 group DM alice+bob+carol
  const m1 = (await postHub("alice", "/send", { text: "hello room" })).body;
  const m2 = (await postHub("alice", "/send", { to: "bob", text: "secret dm to bob" })).body;
  const m3 = (await postHub("alice", "/send", { channel: "ops", text: "ops update" })).body;
  const m4 = (await postHub("alice", "/send", { to: "bob,carol", text: "group chat" })).body;
  await waitUntil(() => portalEvents.events.some((e) => e.id === m4.id), 3000);

  const convsBefore = await (await fetch(`${PORTAL}/conversations`, { headers: { cookie } })).json();
  const byKeyBefore = Object.fromEntries(convsBefore.convs.map((c) => [c.key, c]));

  // --- 1 & 2) POST /react reaches portal via archive, NEVER reaches any seat stream ---
  console.log("\n--- 1) Hub POST /react & stream isolation ---");
  // First with no quiet window, where a pushed message would arrive at once: alice wrote the message bob reacts to,
  // so she is the seat a push would go to. The reaction is taken back so the checks below start clean.
  await postHub("bob", "/react", { ref: m1.id, emoji: "🎉" });
  await postHub("bob", "/react", { ref: m1.id, emoji: "🎉", remove: true });
  const plain = (await postHub("bob", "/send", { text: "after the reaction" })).body;
  await waitUntil(() => aliceStream.events.some((e) => e.id === plain.id), 3000);
  check("a reaction is not pushed to the seat whose message it is on (no quiet window)",
    aliceStream.events.some((e) => e.id === plain.id) && !aliceStream.events.some((e) => e.kind === "react"),
    `alice=${JSON.stringify(aliceStream.events.filter((e) => e.kind === "react"))}`);
  // Turn on a quiet window for alice to prove reactions NEVER enter quiet windows, digests, or wakes.jsonl
  await postHub("alice", "/quiet", { seconds: 1 });
  const wakesFile = path.join(DIR, "wakes.jsonl");
  const wakesBefore = fs.existsSync(wakesFile) ? fs.readFileSync(wakesFile, "utf8").split("\n").filter(Boolean).length : 0;
  const aliceCountBefore = aliceStream.events.length;
  const bobCountBefore = bobStream.events.length;
  const carolCountBefore = carolWs.frames.length;

  const r1 = await postHub("bob", "/react", { ref: m1.id, emoji: "👀" });
  const r2 = await postHub("bob", "/react", { ref: m2.id, emoji: "👍" });
  check("POST /react returns 200 ok with changed=true and delivered_to=0",
    r1.status === 200 && r1.body.ok === true && r1.body.changed === true && r1.body.delivered_to === 0 &&
    r2.status === 200 && r2.body.ok === true && r2.body.changed === true && r2.body.delivered_to === 0,
    `r1=${r1.status}:${JSON.stringify(r1.body)} r2=${r2.status}:${JSON.stringify(r2.body)}`);

  // Turn off alice's quiet window immediately: if reactions had been held, flush() would deliver them now!
  await postHub("alice", "/quiet", { seconds: 0 });
  const wakesAfter = fs.existsSync(wakesFile) ? fs.readFileSync(wakesFile, "utf8").split("\n").filter(Boolean).length : 0;
  check("reactions never enter quiet windows, digests, or wakes.jsonl", wakesAfter === wakesBefore, `wakes=${wakesBefore}->${wakesAfter}`);

  const portalSawReact = await waitUntil(
    () => portalEvents.events.some((e) => e.kind === "react" && e.ref === m1.id && e.emoji === "👀" && e.from === "bob") &&
          portalEvents.events.some((e) => e.kind === "react" && e.ref === m2.id && e.emoji === "👍" && e.from === "bob"),
    3000,
  );
  check("portal /events receives live reaction from archive tail", portalSawReact);

  // Send a probe message from bob -> alice so we know alice's & carol's streams flushed past the reactions
  const probe = (await postHub("bob", "/send", { text: "probe after react" })).body;
  await waitUntil(
    () => aliceStream.events.some((e) => e.id === probe.id) && carolWs.frames.some((e) => e.id === probe.id),
    3000,
  );
  const aliceReacts = aliceStream.events.slice(aliceCountBefore).filter((e) => e.kind === "react");
  const bobReacts = bobStream.events.slice(bobCountBefore).filter((e) => e.kind === "react");
  const carolReacts = carolWs.frames.slice(carolCountBefore).filter((e) => e.kind === "react");
  check("reaction NEVER reaches connected SSE seat streams (alice, bob)",
    aliceReacts.length === 0 && bobReacts.length === 0,
    `alice=${aliceReacts.length} bob=${bobReacts.length}`);
  check("reaction NEVER reaches connected WebSocket seat stream (carol)",
    carolReacts.length === 0,
    `carol=${carolReacts.length}`);

  // Verify archive record shape: {kind:"react", from, to:<sender of ref>, ref, emoji, remove}
  const archLines = readArchiveLines(ARCHIVE_FILE);
  const archR1 = archLines.find((l) => l.kind === "react" && l.ref === m1.id && l.emoji === "👀");
  check("archive record has exact schema {kind:'react', from, to:<sender of ref>, ref, emoji, remove}",
    Boolean(archR1 && archR1.from === "bob" && archR1.to === "alice" && archR1.ref === m1.id && archR1.emoji === "👀" && archR1.remove === false),
    JSON.stringify(archR1));

  // --- Idempotency & fixed emoji list ---
  console.log("\n--- 2) Idempotency, fixed emoji list, remove/re-add ---");
  const lenBeforeDup = readArchiveLines(ARCHIVE_FILE).length;
  const dup = await postHub("bob", "/react", { ref: m1.id, emoji: "👀" });
  const lenAfterDup = readArchiveLines(ARCHIVE_FILE).length;
  check("reacting twice with same person+emoji+message changes nothing",
    dup.status === 200 && dup.body.ok === true && dup.body.changed === false && lenAfterDup === lenBeforeDup,
    `status=${dup.status} changed=${dup.body.changed} lines=${lenBeforeDup}->${lenAfterDup}`);

  const remMissing = await postHub("bob", "/react", { ref: m1.id, emoji: "🎉", remove: true });
  check("removing an absent reaction changes nothing",
    remMissing.status === 200 && remMissing.body.ok === true && remMissing.body.changed === false && readArchiveLines(ARCHIVE_FILE).length === lenBeforeDup,
    `status=${remMissing.status} changed=${remMissing.body.changed}`);

  const badEmoji = await postHub("bob", "/react", { ref: m1.id, emoji: "💩" });
  check("emoji outside fixed 6-emoji list is rejected with 400", badEmoji.status === 400, `status=${badEmoji.status}`);

  // All 6 allowed emojis work
  const allSix = ["👀", "👍", "✅", "❤️", "😄", "🎉"];
  let sixOk = true;
  for (const em of allSix) {
    const r = await postHub("alice", "/react", { ref: m1.id, emoji: em });
    if (r.status !== 200 || !r.body.ok) sixOk = false;
  }
  check("all 6 fixed emojis (👀 👍 ✅ ❤️ 😄 🎉) are accepted", sixOk);

  const rem = await postHub("bob", "/react", { ref: m1.id, emoji: "👀", remove: true });
  const remTwice = await postHub("bob", "/react", { ref: m1.id, emoji: "👀", remove: true });
  check("remove=true archives removal once and second remove is a no-op",
    rem.status === 200 && rem.body.changed === true && rem.body.remove === true &&
    remTwice.status === 200 && remTwice.body.changed === false,
    `rem=${rem.body.changed} remTwice=${remTwice.body.changed}`);

  // --- 3) History, unread counts, last_id, catch-up, check-archive ---
  console.log("\n--- 3) History, unread counts & archive integrity ---");
  const hubHist = await (await fetch(`${HUB}/history?limit=200`, { headers: { "x-chillacks-token": TOK.alice } })).json();
  check("hub /history (chillacks_recent & catch-up) contains zero reactions",
    Array.isArray(hubHist.messages) && hubHist.messages.every((m) => m.kind !== "react"),
    `count=${hubHist.messages?.length}`);

  // Check unread counts & conversation last_id on dm:alice|bob (note: probe was #all, so dm:alice|bob had ONLY m2 + bob's 👍 reaction!)
  const convsAfter = await (await fetch(`${PORTAL}/conversations`, { headers: { cookie } })).json();
  const byKeyAfter = Object.fromEntries(convsAfter.convs.map((c) => [c.key, c]));
  check("reactions leave dm:alice|bob count, last_id, last_ts, and unread tail completely unchanged",
    byKeyAfter["dm:alice|bob"]?.count === byKeyBefore["dm:alice|bob"]?.count &&
    byKeyAfter["dm:alice|bob"]?.last_id === byKeyBefore["dm:alice|bob"]?.last_id &&
    byKeyAfter["dm:alice|bob"]?.last_ts === byKeyBefore["dm:alice|bob"]?.last_ts &&
    JSON.stringify(byKeyAfter["dm:alice|bob"]?.tail) === JSON.stringify(byKeyBefore["dm:alice|bob"]?.tail),
    `before=${JSON.stringify(byKeyBefore["dm:alice|bob"])} after=${JSON.stringify(byKeyAfter["dm:alice|bob"])}`);

  // Check check-archive.mjs passes on an archive containing reactions
  const chk = spawnSync(process.execPath, [path.join(HERE, "check-archive.mjs"), ARCHIVE_FILE], {
    encoding: "utf8",
    windowsHide: true,
  });
  check("check-archive.mjs reports ARCHIVE SOUND with reactions present",
    chk.status === 0 && chk.stdout.includes("ARCHIVE SOUND"),
    `status=${chk.status} out=${chk.stdout.trim().slice(-120)}`);

  // --- 4) Privacy (Point 6) ---
  console.log("\n--- 4) Privacy: visibility follows the target message ---");
  const carolOnDm = await postHub("carol", "/react", { ref: m2.id, emoji: "👀" });
  const carolOnMissing = await postHub("carol", "/react", { ref: 999999, emoji: "👀" });
  check("bystander (carol) cannot react to alice<->bob DM (404, same as unknown id)",
    carolOnDm.status === 404 && carolOnMissing.status === 404,
    `dm=${carolOnDm.status} missing=${carolOnMissing.status}`);

  const carolOnGroup = await postHub("carol", "/react", { ref: m4.id, emoji: "🎉" });
  check("group DM member (carol) CAN react to group DM", carolOnGroup.status === 200 && carolOnGroup.body.changed === true);

  // Portal /history for #ops does not include DM #2 reactions; /history for dm:alice|bob includes #2 reactions
  const histOps = await (await fetch(`${PORTAL}/history?conv=${encodeURIComponent("#ops")}`, { headers: { cookie } })).json();
  const histDm = await (await fetch(`${PORTAL}/history?conv=${encodeURIComponent("dm:alice|bob")}`, { headers: { cookie } })).json();
  check("portal /history returns reactions only for messages in that page (no cross-DM leak)",
    !histOps.reactions?.[String(m2.id)] &&
    Array.isArray(histDm.reactions?.[String(m2.id)]?.["👍"]) &&
    histDm.reactions[String(m2.id)]["👍"].includes("bob") &&
    histDm.messages.every((m) => m.kind !== "react"),
    `opsKeys=${Object.keys(histOps.reactions || {})} dmReacts=${JSON.stringify(histDm.reactions)}`);

  // --- 5) Portal POST /react + CSRF + legacy ack badges ---
  console.log("\n--- 5) Portal POST /react & legacy chillacks_ack badges ---");
  const unauthPortalReact = await fetch(`${PORTAL}/react`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ref: m2.id, emoji: "❤️" }),
  });
  check("portal POST /react refuses unauthenticated request (401)", unauthPortalReact.status === 401);

  const csrfPortalReact = await fetch(`${PORTAL}/react`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin: "https://evil.example" },
    body: JSON.stringify({ ref: m2.id, emoji: "❤️" }),
  });
  check("portal POST /react refuses cross-origin request (403)", csrfPortalReact.status === 403);

  const okPortalReact = await fetch(`${PORTAL}/react`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin: PORTAL },
    body: JSON.stringify({ ref: m2.id, emoji: "❤️" }),
  });
  const okPortalBody = await okPortalReact.json().catch(() => ({}));
  check("portal POST /react succeeds for signed-in owner",
    okPortalReact.status === 200 && okPortalBody.ok === true && okPortalBody.changed === true,
    `status=${okPortalReact.status} body=${JSON.stringify(okPortalBody)}`);

  // Legacy acks: default text -> ✅ badge, emoji-only note -> that emoji badge, ack with words -> stays a line
  await postHub("bob", "/ack", { ref: m3.id });
  await postHub("carol", "/ack", { ref: m3.id, note: "👀" });
  await postHub("bob", "/ack", { ref: m3.id, note: "working on it" });
  await settle(200);
  const histOps2 = await (await fetch(`${PORTAL}/history?conv=${encodeURIComponent("#ops")}`, { headers: { cookie } })).json();
  const rOps = histOps2.reactions?.[String(m3.id)] || {};
  check("default ack maps to ✅ badge and emoji-only ack maps to its emoji badge on #ops message",
    Array.isArray(rOps["✅"]) && rOps["✅"].includes("bob") &&
    Array.isArray(rOps["👀"]) && rOps["👀"].includes("carol") &&
    Object.keys(rOps).length === 2,
    JSON.stringify(rOps));

  // --- 6) Hub restart preserves active reactions (idempotency across restart) ---
  console.log("\n--- 6) Hub restart preserves active reaction state ---");
  for (const ctl of streamAborts) ctl.abort();
  streamAborts = [];
  if (carolWs) { carolWs.close(); carolWs = null; }
  hub.proc.kill();
  await new Promise((r) => hub.proc.once("exit", r));
  hub = startHub();
  check("hub restarts cleanly on archive with reactions", await waitHubUp());
  const afterRestartDup = await postHub("bob", "/react", { ref: m2.id, emoji: "👍" });
  check("hub remembers active reactions across restart (repeat is no-op)",
    afterRestartDup.status === 200 && afterRestartDup.body.changed === false,
    `status=${afterRestartDup.status} body=${JSON.stringify(afterRestartDup.body)}`);

  // --- 7) MCP chillacks_react tool via seat-tools.mjs / channel.mjs ---
  console.log("\n--- 7) MCP chillacks_react tool (seat-tools.mjs / channel.mjs) ---");
  mcpTransport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(HERE, "seat-tools.mjs")],
    env: {
      ...process.env,
      CHILLACKS_AGENT: "bob",
      CHILLACKS_HUB: HUB,
      CHILLACKS_ARCHIVE: DIR,
      CHILLACKS_TOKENS: TOKENS_FILE,
      CHILLACKS_KEY_FILE: "",
      CHILLACKS_TOKEN: "",
      CHILLACKS_TOKEN_FILE: "",
    },
    stderr: "pipe",
  });
  mcpClient = new Client({ name: "react-test", version: "1.0.0" });
  await mcpClient.connect(mcpTransport);
  const listed = await mcpClient.listTools();
  const hasReactTool = listed.tools.some((t) => t.name === "chillacks_react");
  check("seat-tools.mjs / channel.mjs exposes chillacks_react MCP tool", hasReactTool);
  if (hasReactTool) {
    const addRes = await mcpClient.callTool({ name: "chillacks_react", arguments: { msg_id: m4.id, emoji: "😄" } });
    const addTxt = addRes.content?.[0]?.text || "";
    const remRes = await mcpClient.callTool({ name: "chillacks_react", arguments: { msg_id: m4.id, emoji: "😄", remove: true } });
    const remTxt = remRes.content?.[0]?.text || "";
    check("chillacks_react adds and removes a reaction cleanly via MCP",
      addTxt.includes("reacted") && addTxt.includes("😄") && remTxt.includes("removed"),
      `add=${JSON.stringify(addTxt)} rem=${JSON.stringify(remTxt)}`);
  }
} finally {
  for (const ctl of streamAborts) ctl.abort();
  if (carolWs) carolWs.close();
  if (mcpClient) try { await mcpClient.close(); } catch {}
  if (portalServer) try { await portalServer.close(); } catch {}
  if (hub?.proc && hub.proc.exitCode === null) {
    hub.proc.kill();
    await new Promise((r) => hub.proc.once("exit", r));
  }
  try { fs.rmSync(DIR, { recursive: true, force: true }); } catch {}
}

console.log(`\n${passCount} passed, ${failCount} failed`);
if (failCount > 0) {
  process.exitCode = 1;
} else {
  console.log("ALL GREEN: T382 reactions hub, portal, privacy, legacy acks, and MCP.");
}
