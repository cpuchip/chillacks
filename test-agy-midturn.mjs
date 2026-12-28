#!/usr/bin/env node
/* test-agy-midturn.mjs: waiting room messages reach agy between two steps of a running turn, each of them once.
 * A stand-in for agy runs the real hook before each of its model calls and can fail at the awkward moments.
 *
 * Run: node test-agy-midturn.mjs [seed]
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAgyRunner, render } from "./agy-bridge.mjs";
import { createInbox, takeWaiting, topOf, MAX_CHARS } from "./agy-midturn.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(HERE, "agy-midturn-hook.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "chillacks-midturn-"));
const settle = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, what, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await settle(15)) if (cond()) return;
  throw new Error(`timed out: ${what}`);
}

// One turn: per step a pause, then the hook, then the model call. What agy accepts goes into the transcript.
//   [STEPS n]      n model calls after the first
//   [HOOK_FAILS]   the hook runs, and agy never uses its answer (a time limit, a refused answer)
//   [DIE_CLAIMED]  agy dies right after the hook took messages, before it wrote them down (once)
//   [DIE_GOT]      agy dies after it wrote them down (once)
//   [QUOTA]        after the steps, the first model reports its quota
//   [TAIL]         a pause after the last model call, too late for the hook
//   [DIE_BUSY]     agy dies in the middle of its first command (once)
//   [LAST_LOST]    the first message is written down, later ones never are
//   [DIE_END]      agy dies right after the result, and what it took is never written down (once)
//   [LATE]         the messages are written down 200 ms after the result
//   [SAID_FIRST]   agy names the messages in its output 40 ms before it writes them down
const FAKE = path.join(TMP, "fake-agy.mjs");
fs.writeFileSync(FAKE, `
import fs from "node:fs"; import path from "node:path"; import readline from "node:readline"; import { spawnSync } from "node:child_process";
const { T_DIR, T_HOOK, T_STEP } = process.env, argv = process.argv.slice(2);
const conv = argv.includes("--conversation") ? argv[argv.indexOf("--conversation") + 1] : "conv-1";
const model = argv[argv.indexOf("--model") + 1], transcript = path.join(T_DIR, "transcript.jsonl");
const out = (o) => fs.writeSync(1, JSON.stringify(o) + "\\n");
const note = (o) => fs.appendFileSync(path.join(T_DIR, "seen.jsonl"), JSON.stringify(o) + "\\n");
const write = (source, text) => { fs.appendFileSync(transcript, JSON.stringify({ type: "USER_INPUT", source, status: "DONE", content: "<USER_REQUEST>\\n" + text + "\\n</USER_REQUEST>" }) + "\\n"); };
const once = (k) => { const f = path.join(T_DIR, k); if (fs.existsSync(f)) return false; fs.writeFileSync(f, ""); return true; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let queue = Promise.resolve(), inited = false;
readline.createInterface({ input: process.stdin }).on("line", (l) => { queue = queue.then(() => turn(JSON.parse(l).message.content)); });
async function turn(text) {
  if (!inited) { inited = true; out({ event: "init", conversation_id: conv }); }
  write("USER_EXPLICIT", text); note({ how: "turn", text });
  const steps = Number(/\\[STEPS (\\d+)\\]/.exec(text)?.[1] || 0), late = []; let first = true;
  for (let i = 0; i <= steps; i++) {
    if (i) await wait(Number(T_STEP || 60));
    if (i) out({ event: "step_update", step_update: { step_type: i % 2 ? "tool" : "text", state: "DONE" } });
    if (i === 1 && text.includes("[DIE_BUSY]") && once("died")) process.exit(9);
    const r = spawnSync(process.execPath, [T_HOOK], { input: JSON.stringify({ conversationId: conv, transcriptPath: transcript, invocationNum: i }), encoding: "utf8" });
    fs.appendFileSync(path.join(T_DIR, "hooks"), "x");
    if (r.status !== 0) note({ how: "hook-broke", text: r.stderr });
    const got = (JSON.parse(r.stdout).injectSteps || []).map((s) => s.userMessage);
    if (!got.length || text.includes("[HOOK_FAILS]")) continue;
    if (text.includes("[DIE_CLAIMED]") && once("died")) process.exit(9);
    const say = () => { for (const g of got) out({ event: "step_update", step_update: { step_type: "user_input", state: "DONE" } }); };
    if (text.includes("[SAID_FIRST]")) { say(); await wait(40); }
    for (const g of got) { const held = /\\[(LATE|DIE_END)\\]/.test(text) && !(first && text.includes("[LAST_LOST]")); first = false; if (held) { late.push(g); continue; } write("SYSTEM_SDK", g); note({ how: "mid", text: g }); }
    if (text.includes("[DIE_GOT]") && once("died")) process.exit(9);
    if (!text.includes("[SAID_FIRST]")) say();
  }
  if (text.includes("[TAIL]")) await wait(400);
  if (text.includes("[QUOTA]") && model === "one") {
    out({ event: "step_update", step_update: { step_type: "tool", tool_name: "x", state: "DONE" } });
    return out({ event: "result", result: { status: "ERROR", error: "Third-party quota reached. Resets in 2s." } });
  }
  out({ event: "result", result: { status: "SUCCESS", duration_seconds: 1 } });
  if (text.includes("[DIE_END]") && once("died")) process.exit(9);
  if (late.length) { await wait(200); for (const g of late) { write("SYSTEM_SDK", g); note({ how: "mid", text: g }); } }
}
`);

let count = 0;
function bench({ on = true, step = 60, conversation = "conv-1", ...more } = {}) {
  const dir = path.join(TMP, String(++count));
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "transcript.jsonl"), "");
  const list = path.join(dir, "seats.txt");
  fs.writeFileSync(list, on ? "# who\nother-seat\nagy-t   # trial\n" : "agy-tt\n");
  const logs = [];
  const make = () => createAgyRunner({
    seat: "agy-t", primary: "one", fallback: "two", initialConversation: conversation, pumpDelayMs: 20, backoffBaseMs: 40,
    log: (s) => logs.push(s), midturn: { dir: path.join(dir, "midturn"), list }, settleMs: 400, ...more,
    spawnChild: (args, o) => spawn(process.execPath, [FAKE, ...args], { ...o, env: { ...o.env, T_DIR: dir, T_HOOK: HOOK, T_STEP: String(step) } }),
  });
  const seen = () => { try { return fs.readFileSync(path.join(dir, "seen.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)); } catch { return []; } };
  return { dir, list, logs, make, seen, inbox: path.join(dir, "midturn"),
    // "turn:5 mid:6 mid:7", with "again" in front of a message sent a second time and "notice" for the bridge's own words
    story: () => seen().map((s) => `${s.how}:${s.text.startsWith("(You may have") ? "again" : ""}${/\n\[chillacks .*? \(msg #(\d+)/.exec(s.text)?.[1] || "notice"}`).join(" "),
    hooks: () => { try { return fs.statSync(path.join(dir, "hooks")).size; } catch { return 0; } },
    files: () => { try { return fs.readdirSync(path.join(dir, "midturn")).filter((f) => !f.endsWith(".json")); } catch { return []; } } };
}
const msg = (id, text, from = "peer") => render({ id, from, to: "agy-t", text }, "agy-t");
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("messages that arrive during a turn reach it, in order, as messages of their own", async () => {
  const b = bench(), r = b.make(); r.start();
  r.enqueue(msg(1, "work [STEPS 5]"));
  await until(() => b.seen().length, "the first turn");
  const six = msg(2, "two"); r.enqueue(six); r.enqueue(msg(3, "three"));
  await until(() => b.seen().length === 3, "the messages");
  await until(() => b.logs.some((l) => l.startsWith("handed over") && l.endsWith("(0 waiting)")), "the log line");
  assert.equal(r.busy, true, "the log is right while the turn still runs");
  await until(() => !r.busy, "the end");
  assert.equal(b.story(), "turn:1 mid:2 mid:3");
  assert.equal(b.seen()[1].text, six, "the header and the text are what the bridge wrote");
  assert.deepEqual(b.files(), []);
  assert.equal(b.logs.filter((l) => l.startsWith("turn start")).length, 1);
  assert.equal(b.logs.filter((l) => l.startsWith("handed over mid-turn: ")).join(" ").match(/#\d/g).join(), "#2,#3");
  r.stop();
});

test("what is left at the end of a turn goes into the next one together", async () => {
  const b = bench(), r = b.make(); r.start();
  r.enqueue(msg(1, "last words [TAIL]"));
  await until(() => b.hooks() === 1, "its only hook");
  for (const i of [2, 3, 4]) r.enqueue(msg(i, "more"));
  await until(() => b.seen().length === 4 && !r.busy, "all four");
  assert.equal(b.story(), "turn:1 turn:2 mid:3 mid:4");
  assert.ok(b.logs.includes("turn start: #2 (2 waiting)"), JSON.stringify(b.logs));
  assert.ok(b.logs.includes("handed over mid-turn: #3 #4 (0 waiting)"), JSON.stringify(b.logs));
  r.stop();
});

test("a hook that takes a message and fails loses nothing: it comes again, once, and says so", async () => {
  const b = bench(), r = b.make(); r.start();
  r.enqueue(msg(1, "work [STEPS 2] [HOOK_FAILS]"));
  r.enqueue(msg(2, "two")); r.enqueue(msg(3, "three"));
  await until(() => b.seen().length === 3 && !r.busy, "all");
  assert.equal(b.story(), "turn:1 turn:again2 turn:again3");
  assert.deepEqual(b.files(), []);
  r.stop();
});

test("nothing overtakes a message that is sent again", async () => {
  const b = bench(), r = b.make(); r.start();
  r.enqueue(msg(1, "work [STEPS 2] [HOOK_FAILS]")); r.enqueue(msg(2, "two [STEPS 4]")); r.enqueue(msg(3, "three [STEPS 4]"));
  await until(() => b.seen().length === 2, "the second try"); r.enqueue(msg(4, "four"));
  await until(() => b.seen().length === 4 && !r.busy, "all");
  assert.equal(b.story(), "turn:1 turn:again2 turn:again3 mid:4");
  r.stop();
});

test("agy dies between the claim and writing it down: the message still arrives", async () => {
  const b = bench(), r = b.make(); r.start();
  r.enqueue(msg(1, "work [STEPS 2] [DIE_CLAIMED]")); r.enqueue(msg(2, "two"));
  await until(() => b.seen().length === 3 && !r.busy, "the retry");
  assert.equal(b.story(), "turn:1 turn:1 turn:again2");
  r.stop();
});

test("agy dies after it wrote the message down: no second copy, but a notice that names it", async () => {
  const b = bench(), r = b.make(); r.start();
  r.enqueue(msg(1, "work [STEPS 2] [DIE_GOT]")); r.enqueue(msg(2, "two", "other"));
  await until(() => b.seen().length === 4 && !r.busy, "the notice");
  assert.equal(b.story(), "turn:1 mid:2 turn:1 turn:notice");
  assert.match(b.seen()[3].text, /#2 from other/);
  r.stop();
});

test("agy dies while messages only wait: they aren't second copies", async () => {
  const b = bench({ step: 500 }), r = b.make(); r.start();
  r.enqueue(msg(1, "work [STEPS 1] [DIE_BUSY]")); await until(() => b.hooks() === 1, "the first hook");
  r.enqueue(msg(2, "two")); r.enqueue(msg(3, "three"));
  await until(() => b.seen().length >= 4 && !r.busy, "all");
  assert.equal(b.story(), "turn:1 turn:1 mid:2 mid:3");
  r.stop();
});

test("the notice names only the turn that broke off", async () => {
  const b = bench(), r = b.make(); r.start();
  r.enqueue(msg(1, "work [STEPS 2]")); r.enqueue(msg(2, "two"));
  await until(() => b.seen().length === 2 && !r.busy, "a good turn");
  r.enqueue(msg(3, "work [STEPS 2] [DIE_GOT]")); r.enqueue(msg(4, "four"));
  await until(() => b.seen().length === 6 && !r.busy, "the notice");
  assert.match(b.seen()[5].text, /handed #4 from peer\. /);
  r.stop();
});

test("agy dies just after a turn: the next turn is one turn, not two at a time", async () => {
  const b = bench({ step: 200 }), r = b.make(); r.start();
  r.enqueue(msg(1, "work [STEPS 1] [DIE_END]")); r.enqueue(msg(2, "two [STEPS 5]"));
  await until(() => b.seen().length === 2, "the second try");
  for (let i = 0; i < 12; i++) { assert.equal(r.busy, true, "still in its turn"); await settle(50); }
  await until(() => !r.busy, "the end");
  assert.equal(b.story(), "turn:1 turn:again2");
  r.stop();
});

test("agy dies while the bridge still settles a finished turn: no notice about a turn that broke off", async () => {
  const b = bench(), r = b.make(); r.start();
  r.enqueue(msg(1, "work [STEPS 3] [LAST_LOST] [DIE_END]")); r.enqueue(msg(2, "two"));
  await until(() => b.logs.some((l) => l.startsWith("handed over")), "the first message"); r.enqueue(msg(3, "three [STEPS 5]"));
  await until(() => b.seen().length === 3, "the second try"); await settle(100); r.enqueue(msg(4, "four"));
  await until(() => b.seen().length >= 4 && !r.busy, "the last one"); await settle(300);
  assert.equal(b.story(), "turn:1 mid:2 turn:again3 mid:4", "and the next turn takes messages again");
  r.stop();
});

test("a quota switch in the middle: the message is named on the other model, not sent twice", async () => {
  const b = bench(), r = b.make(); r.start();
  r.enqueue(msg(1, "work [STEPS 2] [QUOTA]")); r.enqueue(msg(2, "two"));
  await until(() => b.seen().length === 4 && !r.busy, "the notices");
  assert.equal(b.story(), "turn:1 mid:2 turn:notice turn:notice");
  assert.match(b.seen()[2].text, /quota/); assert.match(b.seen()[3].text, /#2 from peer/);
  assert.equal(r.runningModel, "two");
  r.stop();
});

test("agy writes the message down only after the turn's end: the bridge waits for that", async () => {
  const b = bench(), r = b.make(); r.start();
  r.enqueue(msg(1, "work [LATE]")); r.enqueue(msg(2, "two"));
  await until(() => b.seen().length === 2 && !r.busy, "the late one");
  await settle(500);
  assert.equal(b.story(), "turn:1 mid:2");
  r.enqueue(msg(3, "work [STEPS 2] [DIE_GOT]")); r.enqueue(msg(4, "four"));
  await until(() => b.seen().length === 6 && !r.busy, "the notice");
  assert.match(b.seen()[5].text, /handed #4 from peer\. /, "the late one belonged to a turn that ended well");
  r.stop();
});

test("agy names a message before it writes it down: the log has it at the next step, not only at the end", async () => {
  for (const steps of [3, 4]) { // the next step is a tool once, and something else once
    const b = bench({ step: 200 }), r = b.make(); r.start();
    r.enqueue(msg(1, `work [STEPS ${steps}] [SAID_FIRST]`));
    if (steps === 4) await until(() => b.hooks() === 1, "the first hook");
    r.enqueue(msg(2, "two"));
    await until(() => b.seen().length === 2, "the message");
    await until(() => b.logs.includes("handed over mid-turn: #2 (0 waiting)"), "the log line");
    assert.equal(r.busy, true, "the turn still runs");
    assert.ok(!b.logs.some((l) => l.startsWith("turn SUCCESS")), JSON.stringify(b.logs));
    await until(() => !r.busy, "the end");
    assert.equal(b.story(), "turn:1 mid:2");
    assert.deepEqual(b.files(), []);
    r.stop();
  }
});

test("a seat that isn't on the list works as before, and joins without a restart", async () => {
  const b = bench({ on: false }), r = b.make(); r.start();
  r.enqueue(msg(1, "work [STEPS 3]")); r.enqueue(msg(2, "two"));
  await until(() => b.seen().length === 2 && !r.busy, "two turns");
  assert.equal(b.story(), "turn:1 turn:2");
  assert.equal(fs.existsSync(b.inbox), false, "nothing is written for it");
  fs.writeFileSync(b.list, "agy-t\n");
  r.enqueue(msg(3, "work [STEPS 3]")); r.enqueue(msg(4, "four"));
  await until(() => b.seen().length === 4 && !r.busy, "the other two");
  assert.equal(b.story(), "turn:1 turn:2 turn:3 mid:4");
  r.stop();
});

test("a new conversation: the hook acts as soon as agy has named it", async () => {
  const b = bench({ conversation: "" }), r = b.make(); r.start();
  r.enqueue(msg(1, "work [STEPS 5]")); r.enqueue(msg(2, "two"));
  await until(() => b.seen().length === 2 && !r.busy, "both");
  assert.equal(b.story(), "turn:1 mid:2");
  r.stop();
});

test("a bridge that stops leaves its waiting messages to the next one", async () => {
  const b = bench({ step: 3000 }), first = b.make(); first.start();
  first.enqueue(msg(1, "work [STEPS 1]"));
  await until(() => b.hooks() === 1, "the first hook");
  first.enqueue(msg(2, "two")); first.enqueue(msg(3, "three"));
  first.stop(); await settle(100);
  assert.equal(b.files().length, 2);
  const second = b.make(); second.start();
  await until(() => b.seen().length === 3 && !second.busy, "both");
  assert.equal(b.story(), "turn:1 turn:2 mid:3");
  assert.deepEqual(b.files(), []);
  second.stop();
});

test("a new bridge names what had arrived before it hands over what was waiting", async () => {
  const b = bench({ step: 3000 }), text = msg(2, "two"), box = createInbox(b.inbox); box.bind("agy-t", "conv-1");
  box.offer(text); takeWaiting({ conversationId: "conv-1", transcriptPath: path.join(b.dir, "transcript.jsonl") }, { seat: "agy-t", dir: b.inbox, list: b.list });
  fs.appendFileSync(path.join(b.dir, "transcript.jsonl"), JSON.stringify({ type: "USER_INPUT", content: `<USER_REQUEST>\n${text}` }) + "\n");
  box.offer(msg(3, "three")); box.offer(msg(4, "four"));
  const r = b.make(); r.start();
  await until(() => b.seen().length === 3 && !r.busy, "all");
  assert.equal(b.story(), "turn:notice mid:3 mid:4");
  assert.match(b.seen()[0].text, /handed #2 from peer\. /);
  r.stop();
});

test("a file that can't be replaced for a moment (Windows, while the other side reads it) loses nothing", () => {
  const dir = path.join(TMP, "w"), list = path.join(TMP, "w.txt"), tr = path.join(TMP, "w.jsonl"); fs.writeFileSync(tr, ""); fs.writeFileSync(list, "agy-t\n");
  const box = createInbox(dir), real = { rename: fs.renameSync, unlink: fs.unlinkSync }; let refuse = 0, tried = 0;
  const held = (name, what) => (...a) => {
    if (a.some((f) => name.test(f))) { tried++; if (refuse-- > 0) throw Object.assign(new Error("held"), { code: "EPERM" }); }
    return what(...a);
  };
  const take = () => takeWaiting({ conversationId: "c1", transcriptPath: tr }, { seat: "agy-t", dir, list }).length;
  try {
    fs.renameSync = held(/(seat|transcript)\.json$/, real.rename);
    refuse = 2; box.bind("agy-t", "c1"); box.offer(msg(1, "x")); assert.equal(take(), 1);
    tried = 0; refuse = 99; box.bind("agy-t", "c1"); box.offer(msg(2, "x")); assert.equal(take(), 1);
    assert.equal(tried, 0, "nothing is written again when nothing changed");
    assert.throws(() => box.bind("agy-t", "c2"));
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
    fs.renameSync = real.rename; fs.unlinkSync = held(/\.msg$/, real.unlink);
    refuse = 2; const n = box.offer(msg(3, "x")); assert.equal(box.takeBack(n), true); assert.equal(take(), 0);
    refuse = 99; assert.equal(box.takeBack(box.offer(msg(4, "x"))), false, "it is still there for the hook, so it isn't back");
  } finally { fs.renameSync = real.rename; fs.unlinkSync = real.unlink; }
});

test("a bridge that stops right after a claim: the next one sends that message again and says so", async () => {
  const b = bench({ step: 3000 }), first = b.make(); first.start();
  first.enqueue(msg(1, "work [STEPS 1] [HOOK_FAILS]")); first.enqueue(msg(2, "two"));
  await until(() => b.files().some((f) => f.endsWith(".claimed")), "the claim");
  first.stop(); await settle(100);
  const second = b.make(); second.start();
  await until(() => b.seen().length === 2 && !second.busy, "the message");
  assert.equal(b.story(), "turn:1 turn:again2");
  second.stop();
});

test("the inbox is the seat's own: folder 700, files 600, and no text in the log", async () => {
  const b = bench({ step: 400 }), r = b.make(); r.start();
  r.enqueue(msg(1, "work [STEPS 1]")); await until(() => b.hooks() === 1, "the first hook");
  r.enqueue(msg(2, "between-us"));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(b.inbox).mode & 0o777, 0o700);
    for (const f of fs.readdirSync(b.inbox)) assert.equal(fs.statSync(path.join(b.inbox, f)).mode & 0o777, 0o600, f);
  }
  await until(() => !r.busy, "the end");
  assert.ok(!b.logs.join().includes("between-us"));
  r.stop();
});

test("the hook says nothing for another conversation, a helper's, another seat, or with a setting missing", () => {
  const dir = path.join(TMP, "h"), list = path.join(TMP, "h.txt"), tr = path.join(TMP, "h.jsonl");
  const box = createInbox(dir); box.bind("agy-t", "c1"); fs.writeFileSync(list, "agy-t\nagy-u\n"); fs.writeFileSync(tr, "");
  const n = box.offer(msg(1, "x")), ok = { conversationId: "c1", transcriptPath: tr }, s = { seat: "agy-t", dir, list };
  for (const [i, o] of [
    [{ ...ok, conversationId: "c2" }, s], [{ ...ok, rootConversationId: "c0" }, s], [ok, { ...s, seat: "agy-u" }], [ok, { ...s, seat: "" }],
    [ok, { ...s, dir: "" }], [ok, { ...s, list: "" }], [ok, { ...s, list: "/none" }], [{ conversationId: "c1" }, s], [null, s],
  ]) assert.deepEqual(takeWaiting(i, o), [], JSON.stringify([i, o]));
  assert.throws(() => takeWaiting({ ...ok, transcriptPath: "/none" }, s));
  assert.equal(box.look(n, msg(1, "x")), "waiting", "and it leaves the message where it is");
  assert.deepEqual(takeWaiting({ ...ok, rootConversationId: "c1" }, s), [msg(1, "x")]);
  for (const input of ["", "not json", "{}", "null", JSON.stringify({ ...ok, transcriptPath: "/none" })]) {
    box.offer(msg(2, "y"));
    const r = spawnSync(process.execPath, [HOOK], { input, encoding: "utf8", env: { ...process.env, CHILLACKS_AGENT: "agy-t", AGY_MIDTURN_DIR: dir, AGY_MIDTURN_LIST: list } });
    assert.deepEqual([r.status, r.stdout], [0, "{}\n"], input);
  }
});

test("only the bridge's own header counts as proof, not a number that a peer quotes", () => {
  const dir = path.join(TMP, "p"), list = path.join(TMP, "h.txt"), tr = path.join(TMP, "p.jsonl");
  const box = createInbox(dir); box.bind("agy-t", "c1"); fs.writeFileSync(tr, "");
  const text = msg(7, "real"), n = box.offer(text);
  const line = (content, type = "USER_INPUT") => fs.appendFileSync(tr, JSON.stringify({ type, content }) + "\n");
  line(`<USER_REQUEST>\n${text}`); // before the claim: an earlier copy proves nothing
  takeWaiting({ conversationId: "c1", transcriptPath: tr }, { seat: "agy-t", dir, list });
  line(`<USER_REQUEST>\n${msg(8, `see msg #7: ${text}`)}`); line(topOf(text), "GENERIC"); fs.appendFileSync(tr, '{"type":"USER_INPUT","content":');
  assert.equal(box.look(n, text), "claimed");
  fs.appendFileSync(tr, "\n"); line(`<USER_REQUEST>\n${text}`);
  assert.equal(box.look(n, text), "delivered");
});

test("one hook call hands over a sensible amount, and a longer message goes alone", () => {
  const dir = path.join(TMP, "s"), list = path.join(TMP, "h.txt"), tr = path.join(TMP, "s.jsonl");
  const box = createInbox(dir); box.bind("agy-t", "c1"); fs.writeFileSync(tr, "");
  const long = "x".repeat(MAX_CHARS + 5), texts = [msg(1, "a"), msg(2, long), msg(3, long), msg(4, "d"), msg(5, "e")];
  texts.forEach((t) => box.offer(t));
  const take = () => takeWaiting({ conversationId: "c1", transcriptPath: tr }, { seat: "agy-t", dir, list }).map((t) => texts.indexOf(t) + 1);
  assert.deepEqual([take(), take(), take(), take(), take()], [[1], [2], [3], [4, 5], []]);
});

test("a taken-back message and a claimed one: only one side ever gets it", async () => {
  const dir = path.join(TMP, "r"), list = path.join(TMP, "h.txt"), tr = path.join(TMP, "r.jsonl");
  const box = createInbox(dir); box.bind("agy-t", "c1"); fs.writeFileSync(tr, "");
  const ns = Array.from({ length: 400 }, (_, i) => box.offer(msg(i + 1, "x")));
  const env = { ...process.env, CHILLACKS_AGENT: "agy-t", AGY_MIDTURN_DIR: dir, AGY_MIDTURN_LIST: list };
  const kid = spawn(process.execPath, [HOOK], { env }); let out = "";
  kid.stdout.on("data", (d) => (out += d)); kid.stdin.end(JSON.stringify({ conversationId: "c1", transcriptPath: tr }));
  await until(() => fs.readdirSync(dir).some((f) => f.endsWith(".claimed")), "the hook to start");
  const back = ns.toReversed().filter((n) => box.takeBack(n)).length;
  await new Promise((r) => kid.on("close", r));
  const hook = JSON.parse(out).injectSteps.length, claimed = fs.readdirSync(dir).filter((f) => f.endsWith(".claimed")).length;
  assert.equal(back + claimed, 400); assert.equal(hook, claimed);
});

const seed = Number(process.argv[2] || Date.now() % 1e6);
test(`any mix of steps, deaths and failing hooks: every message arrives, in order, a second copy says so (seed ${seed})`, async () => {
  let x = seed; const rnd = (n) => (x = (x * 48271 + 11) % 2147483647) % n;
  for (let round = 0; round < 6; round++) {
    const b = bench({ step: 25, settleMs: 60 }), r = b.make(); r.start();
    const total = 14, tags = ["", "", "[HOOK_FAILS]", "[DIE_CLAIMED]", "[DIE_GOT]", "[QUOTA]"];
    for (let i = 1; i <= total; i++) { r.enqueue(msg(i, `m [STEPS ${rnd(4)}] ${tags[rnd(tags.length)]}`)); await settle(rnd(90)); }
    await until(() => !r.busy && !r.switching && !r.queueLength && b.seen().some((s) => s.text.includes(`(msg #${total})`)), `round ${round}: ${b.story()}`, 40_000);
    await settle(150); await until(() => !r.busy, "quiet");
    const first = [], known = new Set();
    for (const s of b.story().split(" ")) {
      const [, how, again, id] = /^(\w+):(again)?(\d+|notice)$/.exec(s) || [];
      if (!id || id === "notice") continue;
      if (!known.has(id)) { known.add(id); first.push(Number(id)); }
      else assert.ok(again || how === "turn", `an unmarked second copy: ${b.story()}`);
    }
    assert.deepEqual(first, Array.from({ length: total }, (_, i) => i + 1), b.story());
    assert.deepEqual(b.files(), []);
    r.stop();
  }
});

let bad = 0;
const only = process.env.ONLY;
for (const [name, fn] of tests) {
  if (only && !name.includes(only)) continue;
  try { await fn(); console.log(`ok   ${name}`); } catch (e) { bad++; console.log(`FAIL ${name}\n     ${String(e.message).split("\n").slice(0, 12).join("\n     ")}`); }
}
console.log(`test-agy-midturn: ${bad ? `${bad} failed` : "all passed"}`);
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(bad ? 1 : 0);
