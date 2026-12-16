#!/usr/bin/env node
/* test-sidebar.mjs: the portal's sidebar (v0.3).
 *
 * Part 1 checks the conversation functions in conv.mjs, and that the copy the room page inlines (CLIENT_LIB) gives
 * the same answers. Part 2 runs a REAL hub and the portal on free ports with a temp archive: index keys for each
 * kind, unread counted over the right messages, paging back, a partial last line, redaction of everything served,
 * jumping into an agent conversation (which must create the group through the hub), and the per-group reply count.
 *
 *   node test-sidebar.mjs
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import vm from "node:vm";
import {
  convKey,
  convKind,
  convMembers,
  newConv,
  bumpConv,
  unreadCount,
  sendTargetFor,
  foldIdle,
  createConvIndex,
  CLIENT_LIB,
  TAIL_MAX,
} from "./conv.mjs";
import { createPortalServer } from "./portal.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : `: ${detail}`}`);
};
const settle = (ms = 250) => new Promise((r) => setTimeout(r, ms));
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── Part 1: the conversation functions ───────────────────────────────────────
{
  const ts = "2030-01-01T00:00:00Z";
  check("a #all broadcast keys to all", convKey({ id: 1, from: "a", to: null, channel: null, text: "x", ts }) === "all");
  check("a status and a ledger record key to all",
    convKey({ id: 2, from: "a", to: null, kind: "status" }) === "all" && convKey({ id: 3, from: "a", to: null, kind: "claim" }) === "all");
  check("a channel message keys to #name", convKey({ id: 4, from: "a", channel: "forge" }) === "#forge");
  check("a DM keys to dm:a|b whichever way it goes",
    convKey({ from: "a", to: "b" }) === "dm:a|b" && convKey({ from: "b", to: "a" }) === "dm:a|b");
  check("an ack keys to the DM between the two", convKey({ from: "b", to: "a", kind: "ack", ref: 1 }) === "dm:a|b");
  const rec = { id: 5, from: "c", to: null, group: ["a", "b", "c"], channel: null };
  const copy = { ...rec, to: "a" };
  check("a group record and a member's delivered copy key to the same group",
    convKey(rec) === "group:a|b|c" && convKey(copy) === "group:a|b|c");
  check("kinds and members read back from a key",
    convKind("group:a|b|c") === "group" && eq(convMembers("group:a|b|c"), ["a", "b", "c"]) &&
    convKind("#forge") === "channel" && eq(convMembers("#forge"), []) && convKind("all") === "all");

  const c = newConv("dm:a|me");
  bumpConv(c, { id: 10, from: "a", to: "me", ts }, "me");
  bumpConv(c, { id: 11, from: "me", to: "a", ts }, "me");
  bumpConv(c, { id: 12, from: "a", to: "me", kind: "ack", ref: 11, ts }, "me");
  bumpConv(c, { id: 13, from: "a", to: "me", ts }, "me");
  const dup = bumpConv(c, { id: 13, from: "a", to: "me", ts }, "me");
  check("unread counts messages from others, not mine and not acks", eq(c.tail, [10, 13]) && c.count === 4, JSON.stringify(c));
  check("a message seen again (the live backlog) is not counted twice", dup === false && c.count === 4);
  check("unread after the last id read", unreadCount(c, 0) === 2 && unreadCount(c, 10) === 1 && unreadCount(c, 13) === 0);
  for (let i = 0; i < 30; i++) bumpConv(c, { id: 100 + i, from: "a", to: "me", ts }, "me");
  check(`unread is counted over the last ${TAIL_MAX} only`, unreadCount(c, 0) === TAIL_MAX && c.tail.length === TAIL_MAX);

  check("All sends to #all", eq(sendTargetFor("all", "me").body, {}) && !sendTargetFor("all", "me").join);
  check("a channel sends to the channel", eq(sendTargetFor("#forge", "me").body, { channel: "forge" }));
  check("my DM sends to the other seat", eq(sendTargetFor("dm:a|me", "me").body, { to: "a" }));
  check("my group sends to the others in it", eq(sendTargetFor("group:a|b|me", "me").body, { to: "a,b" }));
  const j = sendTargetFor("dm:a|b", "me");
  check("an agent conversation is a join: to both seats, and the line says who receives it",
    j.join === true && eq(j.body, { to: "a,b" }) && j.label === "Join: sends to a, b and you", JSON.stringify(j));
  const big = sendTargetFor("group:" + ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"].join("|"), "me");
  check("joining a group of 8 says it would pass the limit", big.join && big.over === true, JSON.stringify(big));

  const now = Date.parse("2030-01-10T00:00:00Z");
  const f = foldIdle([{ t: "2030-01-09T00:00:00Z" }, { t: "2029-12-01T00:00:00Z" }, { t: "2030-01-05T00:00:00Z" }], now, (r) => r.t);
  check("rows idle over 7 days fold, each part newest first",
    eq(f.fresh.map((r) => r.t), ["2030-01-09T00:00:00Z", "2030-01-05T00:00:00Z"]) && eq(f.old.map((r) => r.t), ["2029-12-01T00:00:00Z"]));

  // the page runs CLIENT_LIB; it must answer as the module does
  const ctx = vm.createContext({});
  vm.runInContext(CLIENT_LIB + "\nthis.lib={convKey,unreadCount,sendTargetFor,bumpConv,newConv,TAIL_MAX};", ctx);
  const lib = ctx.lib;
  const c2 = lib.newConv("dm:a|me");
  lib.bumpConv(c2, { id: 1, from: "a", to: "me" }, "me");
  check("the page's inlined functions answer as the module's",
    lib.convKey(rec) === convKey(rec) && lib.convKey({ from: "b", to: "a" }) === "dm:a|b" &&
    JSON.stringify(lib.sendTargetFor("dm:a|b", "me")) === JSON.stringify(sendTargetFor("dm:a|b", "me")) &&
    lib.unreadCount(c2, 0) === 1 && lib.TAIL_MAX === TAIL_MAX);

  // the index: one owner-started group, a member answering in it, another answering only to the owner
  const ix = createConvIndex("me");
  const t0 = Date.parse("2030-01-01T00:00:00Z");
  const at = (min) => new Date(t0 + min * 60000).toISOString();
  ix.add({ id: 1, from: "me", to: null, group: ["a", "b", "me"], text: "q", ts: at(0) }, 0, 1);
  ix.add({ id: 2, from: "a", to: null, group: ["a", "b", "me"], text: "r", ts: at(1) }, 1, 1);
  ix.add({ id: 3, from: "b", to: "me", text: "r1", ts: at(2) }, 2, 1);
  ix.add({ id: 4, from: "b", to: "me", kind: "ack", ref: 1, text: "ack", ts: at(3) }, 3, 1);
  ix.add({ id: 5, from: "x", to: "me", text: "not a member", ts: at(4) }, 4, 1);
  ix.add({ id: 6, from: "b", to: "me", text: "two days later", ts: at(60 * 48) }, 5, 1);
  const g = ix.get("group:a|b|me");
  check("an owner-started group counts replies to the group and only to the owner",
    g.replies?.group === 1 && g.replies?.direct === 1, JSON.stringify(g.replies));
}

// ── Part 2: a real hub and the portal ────────────────────────────────────────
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
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "chillacks-sidebar-"));
const TOKENS_FILE = path.join(DIR, "tokens.json");
const ARCHIVE = path.join(DIR, "room.jsonl");
const TOK = {
  owner: "sidebar-owner-token-never-expose-1234567890",
  a: "sidebar-token-a-aaaaaaaaaaaaaaaa",
  b: "sidebar-token-b-bbbbbbbbbbbbbbbb",
  c: "sidebar-token-c-cccccccccccccccc",
};
fs.writeFileSync(TOKENS_FILE, JSON.stringify(TOK));

// a seeded archive: one of each kind, then a long DM thread to page through
const T = (i) => new Date(Date.UTC(2030, 0, 1, 0, 0, i)).toISOString();
const seed = [
  { id: 1, from: "a", to: null, channel: null, text: "to everyone", ts: T(1) },
  { id: 2, from: "a", to: "b", channel: null, text: "a to b", ts: T(2) },
  { id: 3, from: "b", to: "a", channel: null, text: "b to a", ts: T(3) },
  { id: 4, from: "a", to: null, channel: "forge", text: "in forge", ts: T(4) },
  { id: 5, from: "c", to: null, group: ["a", "b", "c"], channel: null, text: "c to the group", ts: T(5) },
  { id: 6, from: "b", to: "a", kind: "ack", ref: 2, text: "ack #2", ts: T(6) },
  { id: 7, from: "a", to: null, channel: null, kind: "status", text: "deploy green", ts: T(7) },
  { id: 8, from: "a", to: "owner", channel: null, text: `hello owner, the token is ${TOK.owner}`, ts: T(8) },
  { id: 9, from: "a", to: null, channel: null, kind: "claim-refused", code: "held", resource: "gpu", text: "claim gpu refused", ts: T(9) },
];
for (let i = 0; i < 30; i++) seed.push({ id: 10 + i, from: i % 2 ? "a" : "b", to: i % 2 ? "b" : "a", channel: null, text: `thread ${i}`, ts: T(10 + i) });
fs.writeFileSync(ARCHIVE, seed.map((m) => JSON.stringify(m)).join("\n") + "\n");

const env = { ...process.env, CHILLACKS_PORT: String(PORT), CHILLACKS_ARCHIVE: DIR, CHILLACKS_TOKENS: TOKENS_FILE };
delete env.CHILLACKS_TOKEN;
const hub = spawn(process.execPath, ["hub.mjs"], { env, stdio: ["ignore", "ignore", "pipe"] });
hub.log = "";
hub.stderr.on("data", (d) => (hub.log += d));
for (let i = 0; i < 40 && !/chillacks hub/.test(hub.log); i++) await settle(150);
if (!/chillacks hub/.test(hub.log)) {
  console.error(`hub failed to start:\n${hub.log}`);
  process.exit(2);
}
const hubSend = async (who, body) =>
  (await fetch(`${HUB}/send`, { method: "POST", headers: { "content-type": "application/json", "x-chillacks-token": TOK[who] }, body: JSON.stringify(body) })).json();

const portal = createPortalServer({
  host: "127.0.0.1",
  port: 0,
  me: "owner",
  hub: HUB,
  dir: DIR,
  tokensFile: TOKENS_FILE,
  authFile: path.join(DIR, "portal-auth.json"),
  startPresence: false,
  watchArchive: false,
  log: () => {},
});

try {
  const addr = await portal.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  portal.setPublicUrl(base);
  const code = portal.auth.signinCode("owner", { label: "test", now: Date.now() });
  const si = await fetch(`${base}/signin`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code }).toString(),
    redirect: "manual",
  });
  const cookie = /^([^=]+=[^;]+)/.exec(si.headers.get("set-cookie") || "")?.[1] || "";
  const H = { cookie };
  const getJ = async (p) => {
    const r = await fetch(`${base}${p}`, { headers: H });
    const text = await r.text();
    return { status: r.status, text, body: JSON.parse(text) };
  };

  // signed out: the new routes refuse like the rest
  for (const p of ["/conversations", "/history?conv=all"]) {
    const r = await fetch(`${base}${p}`);
    check(`unauthenticated GET ${p.split("?")[0]} refused with 401`, r.status === 401);
  }

  // index keys for each kind
  const cv = await getJ("/conversations");
  const byKey = Object.fromEntries(cv.body.convs.map((c) => [c.key, c]));
  check("GET /conversations answers", cv.status === 200 && cv.body.me === "owner", cv.text.slice(0, 200));
  check("the index has a key for each kind: all, #channel, dm, group",
    ["all", "#forge", "dm:a|b", "dm:a|owner", "group:a|b|c"].every((k) => byKey[k]), Object.keys(byKey).join(" "));
  check("all counts every archived line", byKey.all.count === seed.length, `${byKey.all.count}`);
  check("dm:a|b holds both directions and the ack", byKey["dm:a|b"].count === 33, `${byKey["dm:a|b"].count}`);
  check("statuses and ledger records stay in all, not in a conversation of their own",
    !Object.keys(byKey).some((k) => k !== "all" && convKind(k) === "all"));
  check("unread in dm:a|b is counted over messages, not the ack", !byKey["dm:a|b"].tail.includes(6) && byKey["dm:a|b"].tail.length === TAIL_MAX);
  check("unread in all skips statuses and ledger records", !byKey.all.tail.includes(7) && !byKey.all.tail.includes(9));
  check("an agent group is not marked as started by the owner", byKey["group:a|b|c"].started_by_me === false && !byKey["group:a|b|c"].replies);
  check("/conversations redacts a token in what it serves", !cv.text.includes(TOK.owner));

  // paging back
  const p1 = await getJ("/history?conv=" + encodeURIComponent("dm:a|b") + "&limit=10");
  const ids1 = p1.body.messages.map((m) => m.id);
  check("history returns the newest page, oldest first", eq(ids1, [30, 31, 32, 33, 34, 35, 36, 37, 38, 39]) && p1.body.more === true, JSON.stringify(ids1));
  const p2 = await getJ("/history?conv=" + encodeURIComponent("dm:a|b") + "&limit=10&before=30");
  const ids2 = p2.body.messages.map((m) => m.id);
  check("before=ID pages back with no overlap", eq(ids2, [20, 21, 22, 23, 24, 25, 26, 27, 28, 29]), JSON.stringify(ids2));
  const p3 = await getJ("/history?conv=" + encodeURIComponent("dm:a|b") + "&limit=50&before=12");
  check("the first page says there is no more", eq(p3.body.messages.map((m) => m.id), [2, 3, 6, 10, 11]) && p3.body.more === false,
    JSON.stringify(p3.body.messages.map((m) => m.id)));
  const pg = await getJ("/history?conv=" + encodeURIComponent("group:a|b|c"));
  check("a group's history is the group record", pg.body.messages.length === 1 && pg.body.messages[0].id === 5);
  const pn = await getJ("/history?conv=" + encodeURIComponent("dm:nobody|owner"));
  check("a conversation with no messages yet answers empty, not an error", pn.status === 200 && pn.body.messages.length === 0);
  const pr = await getJ("/history?conv=" + encodeURIComponent("dm:a|owner"));
  check("history redacts a token in a message", pr.body.messages[0]?.text.includes("[REDACTED]") && !pr.text.includes(TOK.owner), pr.text.slice(0, 200));

  // jump in: the composer in an agent conversation sends to all of them, and the hub makes the group
  const target = sendTargetFor("dm:a|b", "owner");
  const sent = await fetch(`${base}/send`, {
    method: "POST",
    headers: { ...H, "content-type": "application/json", origin: base },
    body: JSON.stringify({ text: "jumping in", ...target.body }),
  });
  const sj = await sent.json();
  check("jumping in sends one group DM with the owner and both seats", sent.status === 200 && eq(sj.group, ["a", "b", "owner"]), JSON.stringify(sj));
  const gk = convKey({ from: "owner", to: target.body.to, group: sj.group });
  check("the page's switch key is the new group's key", gk === "group:a|b|owner", gk);
  await settle(200);
  const cv2 = await getJ("/conversations");
  const g2 = cv2.body.convs.find((c) => c.key === gk);
  check("the group appears in the index, started by the owner", g2 && g2.started_by_me === true && eq(g2.members, ["a", "b", "owner"]), JSON.stringify(g2));
  const gh = await getJ("/history?conv=" + encodeURIComponent(gk));
  check("its history holds the owner's message, archived once", gh.body.messages.length === 1 && gh.body.messages[0].from === "owner" && gh.body.messages[0].to === null,
    JSON.stringify(gh.body.messages));
  check("the agents' own thread is unchanged by the join", cv2.body.convs.find((c) => c.key === "dm:a|b").count === byKey["dm:a|b"].count);

  // the reply count: a answers the group, b answers only the owner, c (not a member) does not count
  await hubSend("a", { to: "b,owner", text: "answering everyone" });
  await hubSend("b", { to: "owner", text: "answering only you" });
  await hubSend("c", { to: "owner", text: "not in the group" });
  await settle(200);
  const cv3 = await getJ("/conversations");
  const g3 = cv3.body.convs.find((c) => c.key === gk);
  check("the group's reply count: 1 to the whole group, 1 only to the owner", g3?.replies?.group === 1 && g3?.replies?.direct === 1, JSON.stringify(g3?.replies));

  // a last line with no newline yet is a write in progress: not served, and served once when it completes
  const partial = JSON.stringify({ id: 9000, from: "a", to: "b", channel: null, text: "half written", ts: T(59) });
  fs.appendFileSync(ARCHIVE, partial.slice(0, 30));
  const hp = await getJ("/history?conv=" + encodeURIComponent("dm:a|b") + "&limit=5");
  check("a partial last line is not served", !hp.text.includes("half written"));
  fs.appendFileSync(ARCHIVE, partial.slice(30) + "\n");
  const hp2 = await getJ("/history?conv=" + encodeURIComponent("dm:a|b") + "&limit=5");
  check("once completed it is served, once", hp2.body.messages.filter((m) => m.id === 9000).length === 1, JSON.stringify(hp2.body.messages.map((m) => m.id)));

  // /state passes the roster through redacted; box and client reach the page
  await hubSend("a", { kind: "status", text: `status carrying ${TOK.owner}` });
  const ctl = new AbortController();
  await fetch(`${HUB}/stream?agent=b&box=box-b&client=agy`, { headers: { "x-chillacks-token": TOK.b }, signal: ctl.signal });
  await settle(200);
  const st = await getJ("/state");
  check("/state carries where each seat runs", st.body.seats?.b?.box === "box-b" && st.body.seats?.b?.client === "agy", JSON.stringify(st.body.seats));
  check("/state redacts a token in a seat's status", !st.text.includes(TOK.owner) && /\[REDACTED\]/.test(st.body.status?.a?.text || ""), st.text.slice(0, 300));
  ctl.abort();

  // the page: its script parses, carries the sidebar, and writes text through textContent only
  const page = await (await fetch(`${base}/`, { headers: H })).text();
  const script = /<script>([\s\S]*)<\/script>/.exec(page)?.[1] || "";
  let parses = true;
  try { new vm.Script(script); } catch (e) { parses = String(e); }
  check("the room page's script parses", parses === true, String(parses));
  check("on a phone, the open drawer has a scrim and closes on a tap outside it",
    page.includes('<div id="scrim">') && page.includes('#side.open~#scrim{display:block') && page.includes('!e.target.closest("#side,#drawer")'));
  check("Enter is a new line and Shift+Enter sends",
    page.includes('e.key==="Enter"&&e.shiftKey&&!e.isComposing') && page.includes("(Shift+Enter sends)") && !page.includes("!e.shiftKey"));
  check("the page has the sidebar sections", ["DIRECT MESSAGES", "CHANNELS", "BETWEEN AGENTS", 'id="drawer"'].every((s) => page.includes(s)));
  check("the page never writes HTML from data (no innerHTML, outerHTML, insertAdjacentHTML or document.write)",
    !/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(script));
  check("the destination dropdown is gone", !page.includes('id="dest"'));
  check("the page holds no hub token", !page.includes(TOK.owner));
} finally {
  await portal.close();
  try { hub.kill(); } catch {}
  await settle(200);
  fs.rmSync(DIR, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
