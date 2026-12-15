#!/usr/bin/env node
/* test-groups.mjs: group DMs, and where each seat runs (box and client on the roster).
 *
 * A group DM is `to: "a,b,c"`. The hub archives it once ({to: null, group: [sorted]}) and delivers each member a
 * copy with `to` set to that member, so every listener in use reads it as a plain DM. Every seat listens on a real
 * stream here, so "each member once" and "a non-member nothing" are observed, not assumed.
 *
 *   node test-groups.mjs
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { head, renderLine } from "./frame.mjs";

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
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "chillacks-groups-"));
const TOKENS_FILE = path.join(DIR, "tokens.json");
const ARCHIVE = path.join(DIR, "room.jsonl");

const NAMES = ["alice", "bob", "carol", "dave", "eve"];
const TOK = Object.fromEntries(NAMES.map((n) => [n, `groups-token-${n}-${"x".repeat(16)}`]));
fs.writeFileSync(TOKENS_FILE, JSON.stringify(TOK));
const [A, B, C, D, E] = NAMES;

let fails = 0;
let passes = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${!ok && detail ? "  :: " + detail : ""}`);
  if (ok) passes++;
  else fails++;
};
const settle = (ms = 250) => new Promise((r) => setTimeout(r, ms));

function startHub() {
  const env = { ...process.env, CHILLACKS_PORT: String(PORT), CHILLACKS_ARCHIVE: DIR, CHILLACKS_TOKENS: TOKENS_FILE };
  delete env.CHILLACKS_TOKEN;
  const hub = spawn(process.execPath, ["hub.mjs"], { env, stdio: ["ignore", "ignore", "pipe"] });
  hub.log = "";
  hub.stderr.on("data", (d) => (hub.log += d));
  return hub;
}
async function waitUp(hub) {
  for (let i = 0; i < 40 && !/chillacks hub/.test(hub.log); i++) await settle(150);
  if (!/chillacks hub/.test(hub.log)) {
    console.error(`hub failed to start:\n${hub.log}`);
    process.exit(2);
  }
}

let hub = startHub();
process.on("exit", () => {
  try { hub.kill(); } catch {}
  fs.rmSync(DIR, { recursive: true, force: true });
});
await waitUp(hub);

const hdr = (agent) => ({ "content-type": "application/json", "x-chillacks-token": TOK[agent] });
const post = async (agent, p, body) => {
  const r = await fetch(`${HUB}${p}`, { method: "POST", headers: hdr(agent), body: JSON.stringify(body) });
  return { status: r.status, ...(await r.json()) };
};
const get = async (p) => (await fetch(`${HUB}${p}`, { headers: hdr(A) })).json();
const lines = () =>
  fs.existsSync(ARCHIVE) ? fs.readFileSync(ARCHIVE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];

const inbox = Object.fromEntries(NAMES.map((n) => [n, []]));
const streams = [];
async function listen(agent, query = "") {
  const ctl = new AbortController();
  streams.push(ctl);
  const res = await fetch(`${HUB}/stream?agent=${agent}${query}`, { headers: hdr(agent), signal: ctl.signal });
  (async () => {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ done: true }));
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) !== -1) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        for (const line of frame.split("\n")) if (line.startsWith("data: ")) inbox[agent].push(JSON.parse(line.slice(6)));
      }
    }
  })();
  return ctl;
}
const got = (agent, id) => inbox[agent].filter((m) => m.id === id || (m.kind === "digest" && m.ids?.includes(id)));

// ── where a seat runs ───────────────────────────────────────────────────────
await listen(A, "&box=box-one&client=claude");
await listen(B, "&box=box-two&client=agy");
await listen(C, "&box=bad%20box%3Cx%3E%0Anext&client=codex");
await listen(D); // an old listener: sends neither
await listen(E, "&box=box-one&client=orb");
await settle(400);

const roster = await get("/roster");
check("roster.seats gives box and client per present seat",
  roster.seats?.[A]?.box === "box-one" && roster.seats?.[A]?.client === "claude" &&
  roster.seats?.[B]?.box === "box-two" && roster.seats?.[B]?.client === "agy",
  JSON.stringify(roster.seats));
check("roster.seats gives since as an ISO time", !Number.isNaN(Date.parse(roster.seats?.[A]?.since || "")), JSON.stringify(roster.seats?.[A]));
check("a seat that sends neither has box and client null", roster.seats?.[D] && roster.seats[D].box === null && roster.seats[D].client === null, JSON.stringify(roster.seats?.[D]));
check("a box holding spaces, brackets or a line break is reduced to name characters",
  roster.seats?.[C]?.box === "badboxxnext", JSON.stringify(roster.seats?.[C]));

// ── a group DM ──────────────────────────────────────────────────────────────
const before = lines().length;
const g = await post(A, "/send", { to: `${C}, ${B}`, text: "group hello" });
await settle(400);
check("a group DM is accepted, delivered to the two other members", g.status === 200 && g.delivered_to === 2, JSON.stringify(g));
check("the reply names the sorted group, sender included", JSON.stringify(g.group) === JSON.stringify([A, B, C]), JSON.stringify(g.group));
for (const n of [B, C]) {
  const copies = got(n, g.id);
  check(`${n} receives the group DM exactly once`, copies.length === 1, JSON.stringify(copies));
  check(`${n}'s copy has to set to ${n} and the group beside it`,
    copies[0]?.to === n && JSON.stringify(copies[0]?.group) === JSON.stringify([A, B, C]) && copies[0]?.from === A,
    JSON.stringify(copies[0]));
}
check("the sender does not receive its own group DM", got(A, g.id).length === 0);
check("a seat outside the group receives nothing", got(D, g.id).length === 0 && got(E, g.id).length === 0);
const recs = lines().slice(before).filter((m) => m.text === "group hello");
check("the archive holds ONE record for the group DM", recs.length === 1, JSON.stringify(recs));
check("that record has to null and the sorted group",
  recs[0]?.to === null && JSON.stringify(recs[0]?.group) === JSON.stringify([A, B, C]) && recs[0]?.channel === null,
  JSON.stringify(recs[0]));

// An old-style listener filters on msg.to === SEAT (stewards-bridge) and renders through frame.mjs: the copy reads
// as an ordinary DM from the sender, and the header names the group.
const bobCopy = got(B, g.id)[0] || {};
check("an old-style listener sees a plain DM (to === its seat, not an ack)", bobCopy.to === B && bobCopy.from === A && bobCopy.kind === undefined);
check("the listener header reads as a DM and names the group",
  head(bobCopy).startsWith(`[chillacks DM] from ${A} (msg #${g.id}`) && head(bobCopy).includes(`group=${A},${B},${C}`),
  head(bobCopy));
check("a header for a plain DM is unchanged (no group)", !renderLine({ id: 1, from: A, to: B, text: "x" }).includes("group="));

// ── replies and history ────────────────────────────────────────────────────
const reply = await post(B, "/send", { to: [A, B, C].join(","), text: "group reply" });
await settle(300);
check("a member replies with to= the list; the others get it", got(A, reply.id).length === 1 && got(C, reply.id).length === 1 && got(B, reply.id).length === 0);
const hist = await get("/history?limit=50");
check("/history carries the group record", hist.messages.some((m) => m.id === g.id && Array.isArray(m.group)));
const allLane = await get("/history?limit=50&channel=all");
check("/history?channel=all does not count a group DM as #all", !allLane.messages.some((m) => m.id === g.id), JSON.stringify(allLane.messages.map((m) => m.id)));

const collapse = await post(A, "/send", { to: `${B},`, text: "just bob" });
await settle(250);
const cRec = lines().find((m) => m.id === collapse.id);
check("a list that comes down to one other seat is a plain DM", collapse.status === 200 && cRec?.to === B && cRec.group === undefined, JSON.stringify(cRec));
const withSelf = await post(A, "/send", { to: `${A},${B},${C}`, text: "self listed" });
check("naming yourself in the list is allowed, and counted once", withSelf.status === 200 && JSON.stringify(withSelf.group) === JSON.stringify([A, B, C]), JSON.stringify(withSelf));

// ── refusals ────────────────────────────────────────────────────────────────
const n0 = lines().length;
const nine = await post(A, "/send", { to: ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"].join(","), text: "nine" });
check("a group of 9 (8 named plus the sender) is refused (400)", nine.status === 400 && /at most 8/.test(nine.error || ""), JSON.stringify(nine));
const eight = await post(A, "/send", { to: ["s1", "s2", "s3", "s4", "s5", "s6", "s7"].join(","), text: "eight" });
check("a group of 8 is accepted", eight.status === 200 && eight.group?.length === 8, JSON.stringify(eight));
const empty = await post(A, "/send", { to: " , ,", text: "nobody" });
check("an empty list is refused (400)", empty.status === 400, JSON.stringify(empty));
const onlyMe = await post(A, "/send", { to: `${A},`, text: "me alone" });
check("a list of only the sender is refused (400)", onlyMe.status === 400, JSON.stringify(onlyMe));
for (const bad of [`${B},c d`, `${B},<x>`, `${B},-lead`, `${B},${"y".repeat(65)}`, `${B},a\nb`]) {
  const r = await post(A, "/send", { to: bad, text: "bad name" });
  check(`a bad name in the list is refused (400): ${JSON.stringify(bad).slice(0, 30)}`, r.status === 400, JSON.stringify(r));
}
for (const bad of ["b|michael", "a\nb", "<x>"]) {
  const r = await post(A, "/send", { to: bad, text: "bad plain to" });
  check(`a plain to that is not a seat name is refused (400): ${JSON.stringify(bad)}`, r.status === 400, JSON.stringify(r));
}
check("no refused group left a record in the archive",
  !lines().slice(n0).some((m) => ["nine", "nobody", "me alone", "bad name", "bad plain to"].includes(m.text)));
check("unknown members are named back to the sender", eight.unknown === true && eight.unknown_members?.includes("s1"), JSON.stringify(eight));

// ── quiet windows hold a group DM per member ───────────────────────────────
await post(C, "/quiet", { seconds: 1 });
const q = await post(A, "/send", { to: `${B},${C}`, text: "held for carol" });
await settle(250);
check("a member with no window gets it at once", got(B, q.id).length === 1);
check("a member with a quiet window has it held", got(C, q.id).length === 0);
check("the reply says who is holding it", q.held_by?.[C] === 1, JSON.stringify(q));
await settle(1300);
const held = got(C, q.id);
check("when the window closes the held copy arrives once, addressed to that member", held.length === 1 && held[0].to === C && held[0].group?.includes(C), JSON.stringify(held));

// a hard kill while a group copy is held: the restarted hub delivers that member its own copy, not the to-null record
await post(C, "/quiet", { seconds: 5 });
const crash = await post(A, "/send", { to: `${B},${C}`, text: "held when the hub died" });
await settle(300);
check("before the kill, the held copy has not reached carol", got(C, crash.id).length === 0);
for (const s of streams) s.abort();
hub.kill("SIGKILL");
await settle(400);
hub = startHub();
await waitUp(hub);
await listen(C);
await settle(700);
const rec = got(C, crash.id);
check("after a hard kill and restart, carol gets her held copy once, with to set to her", rec.length === 1 && rec[0].to === C && rec[0].group?.length === 3, JSON.stringify(rec));

console.log(`\n${passes} passed, ${fails} failed`);
for (const s of streams) s.abort();
process.exit(fails ? 1 : 0);
