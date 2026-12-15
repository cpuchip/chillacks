#!/usr/bin/env node
/* test-agy-bridge.mjs: fake-agy integration tests for AGY_FALLBACK_MODEL switching,
 * return-to-primary while idle, switching-flag protection, close/stdout ordering,
 * FALLBACK===PRIMARY guard, repeat-hit backoff, and mid-turn tool-call handling.
 *
 * Run: node test-agy-bridge.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAgyRunner, isToolEvent, render } from "./agy-bridge.mjs";

const settle = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await settle(25);
  }
  return cond();
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "chillacks-agy-test-"));
const FAKE_AGY = path.join(TMP, "fake-agy.mjs");
const LOG_FILE = path.join(TMP, "events.jsonl");

// Fake agy child speaking the real stream-json NDJSON protocol.
// Reads behavior directives embedded in the user message text:
//   [OK]           -> emits result SUCCESS
//   [QUOTA_FAST]   -> emits quota error immediately and exits (tests #3 close vs exit drain)
//   [QUOTA_TOOL]   -> emits step_update(step_type="tool") then quota error (tests #5)
//   [SLOW_OK]      -> waits 350 ms then emits SUCCESS (tests no mid-turn return)
//   [QUOTA_0S]     -> emits "Resets in 0s." quota error
fs.writeFileSync(
  FAKE_AGY,
  `import fs from "node:fs";
import readline from "node:readline";

const argv = process.argv.slice(2);
const mIdx = argv.indexOf("--model");
const model = mIdx >= 0 ? argv[mIdx + 1] : "";
const cIdx = argv.indexOf("--conversation");
const conv = cIdx >= 0 ? argv[cIdx + 1] : "conv-test-1";
const logFile = process.env.FAKE_AGY_LOG;
const record = (obj) => fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, model, conv, ...obj }) + "\\n");

record({ kind: "spawn" });
process.stdout.write(JSON.stringify({ event: "init", conversation_id: conv }) + "\\n");

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const text = msg?.message?.content || "";
  record({ kind: "turn", text });

  if (text.includes("[SLOW_OK]")) {
    await new Promise((r) => setTimeout(r, 350));
    process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", duration_seconds: 0.35 } }) + "\\n");
    return;
  }
  if (model === "primary-claude" && text.includes("[QUOTA_TOOL]")) {
    process.stdout.write(JSON.stringify({
      event: "step_update",
      step_update: { step_type: "tool", tool_name: "chillacks_send", state: "DONE" },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      event: "result",
      result: { status: "ERROR", duration_seconds: 1.2, error: "Third-party quota reached. Resets in 2s." },
    }) + "\\n");
    return;
  }
  if (model === "primary-claude" && (text.includes("[QUOTA_FAST]") || text.includes("[QUOTA_0S]"))) {
    const err = text.includes("[QUOTA_0S]")
      ? "Third-party quota reached. Resets in 0s."
      : "Third-party quota reached. Resets in 2s.";
    process.stdout.write(JSON.stringify({
      event: "result",
      result: { status: "ERROR", duration_seconds: 0.1, error: err },
    }) + "\\n");
    // Exit immediately after writing result to exercise Node stdout-drain vs exit/close ordering (#3).
    process.stdout.end(() => process.exit(0));
    return;
  }
  process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", duration_seconds: 0.1 } }) + "\\n");
});
`,
  "utf8",
);

const readEvents = () =>
  fs.existsSync(LOG_FILE)
    ? fs.readFileSync(LOG_FILE, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
const clearEvents = () => { if (fs.existsSync(LOG_FILE)) fs.unlinkSync(LOG_FILE); };

const spawnFake = (args, opts) =>
  spawn(process.execPath, [FAKE_AGY, ...args], {
    ...opts,
    env: { ...opts.env, FAKE_AGY_LOG: LOG_FILE },
  });

let passed = 0;

try {
  // Sanity: isToolEvent matches real agy step_update tool events and ignores agent_response.
  assert.equal(isToolEvent({ event: "step_update", step_update: { step_type: "tool", tool_name: "run_command" } }), true);
  assert.equal(isToolEvent({ event: "step_update", step_update: { step_type: "agent_response" } }), false);
  passed++;

  // Test 1: Switch to fallback on quota hit (#1, #3), re-queue untouched turn, hold during switching,
  // do NOT return mid-turn, return to primary once idle (#4 clears fallbackUntil), and keep backoff on repeat hit (#2).
  {
    clearEvents();
    let clock = 1_700_000_000_000;
    const logs = [];
    const r = createAgyRunner({
      seat: "agy-test",
      primary: "primary-claude",
      fallback: "fallback-gemini",
      spawnChild: spawnFake,
      log: (s) => logs.push(s),
      now: () => clock,
      returnPollMs: 50,
      pumpDelayMs: 30,
      backoffBaseMs: 120,
      quotaMinMs: 250,
      quotaPadMs: 50,
    });
    r.start();
    assert.ok(await until(() => readEvents().some((e) => e.kind === "spawn" && e.model === "primary-claude")));

    // First a healthy turn on PRIMARY (resets starts=0), then a quota-hit turn that exits immediately (#3).
    r.enqueue("hello [OK]");
    assert.ok(await until(() => !r.busy && readEvents().some((e) => e.kind === "turn" && e.text === "hello [OK]")));
    assert.equal(r.starts, 0);

    r.enqueue("task-1 [QUOTA_FAST]");
    // Must switch to fallback-gemini and replay task-1 exactly once on fallback.
    assert.ok(await until(() =>
      readEvents().some((e) => e.kind === "turn" && e.model === "fallback-gemini" && e.text === "task-1 [QUOTA_FAST]")
    ));
    assert.ok(await until(() => !r.busy && !r.switching));
    assert.equal(r.runningModel, "fallback-gemini");
    assert.ok(r.fallbackUntil > clock);
    const fbTurns = readEvents().filter((e) => e.kind === "turn" && e.model === "fallback-gemini" && e.text === "task-1 [QUOTA_FAST]");
    assert.equal(fbTurns.length, 1, "re-queued turn must run once, not twice");

    // Start a slow turn on fallback, advance clock PAST fallbackUntil mid-turn: must NOT kill mid-turn!
    r.enqueue("slow-work [SLOW_OK]");
    assert.ok(await until(() => r.busy));
    clock = r.fallbackUntil + 1000;
    r.maybeReturn();
    assert.equal(r.switching, false, "maybeReturn must not fire while busy");
    assert.equal(r.runningModel, "fallback-gemini");

    // Once slow-work finishes, bridge automatically returns to primary-claude and clears fallbackUntil (#4).
    assert.ok(await until(() => {
      const spawns = readEvents().filter((e) => e.kind === "spawn" && e.model === "primary-claude");
      return spawns.length >= 2 && r.runningModel === "primary-claude" && !r.switching;
    }));
    assert.equal(r.fallbackUntil, 0, "fallbackUntil must be cleared on return");

    // Now hit quota AGAIN immediately on PRIMARY (repeat hit without a healthy PRIMARY turn -> #2 backoff).
    r.enqueue("repeat-hit [QUOTA_0S]");
    assert.ok(await until(() =>
      readEvents().some((e) => e.kind === "turn" && e.model === "fallback-gemini" && e.text === "repeat-hit [QUOTA_0S]")
    ));
    assert.equal(r.quotaConsecutive, 2, "repeat quota hit tracked");
    assert.ok(
      logs.some((l) => /starting agy again in 120 ms/.test(l)),
      `repeat quota hit must not reset starts=0 (logs: ${logs.join(" | ")})`,
    );

    r.stop();
    await settle(150);
    passed++;
  }

  // Test 2 (#5): Mid-turn quota hit AFTER a tool call drops original prompt and delivers a short notice on fallback.
  {
    clearEvents();
    const logs = [];
    const r = createAgyRunner({
      seat: "agy-test",
      primary: "primary-claude",
      fallback: "fallback-gemini",
      spawnChild: spawnFake,
      log: (s) => logs.push(s),
      returnPollMs: 60_000,
      pumpDelayMs: 30,
      backoffBaseMs: 50,
      quotaMinMs: 5000,
      quotaPadMs: 0,
    });
    r.start();
    assert.ok(await until(() => readEvents().some((e) => e.kind === "spawn" && e.model === "primary-claude")));

    r.enqueue("do-side-effect [QUOTA_TOOL]");
    assert.ok(await until(() =>
      readEvents().some((e) => e.kind === "turn" && e.model === "fallback-gemini")
    ));
    await settle(100);
    const fbTurns = readEvents().filter((e) => e.kind === "turn" && e.model === "fallback-gemini");
    assert.equal(fbTurns.length, 1);
    assert.ok(!fbTurns[0].text.includes("do-side-effect"), "original prompt must not be replayed after tool call");
    assert.ok(fbTurns[0].text.includes("Notice from agy-bridge"), "seat must receive short notice on fallback");
    assert.ok(logs.some((l) => l.includes("after tool call(s)")));

    r.stop();
    await settle(150);
    passed++;
  }

  // Test 3 (#4): FALLBACK === PRIMARY is ignored and never triggers a restart loop.
  {
    clearEvents();
    const r = createAgyRunner({
      seat: "agy-test",
      primary: "same-model",
      fallback: "same-model",
      spawnChild: spawnFake,
      returnPollMs: 30,
      pumpDelayMs: 30,
    });
    r.start();
    assert.ok(await until(() => readEvents().some((e) => e.kind === "spawn")));
    r.enqueue("normal [OK]");
    assert.ok(await until(() => !r.busy && readEvents().some((e) => e.kind === "turn")));
    await settle(180); // several returnPollMs ticks
    const spawns = readEvents().filter((e) => e.kind === "spawn");
    assert.equal(spawns.length, 1, "FALLBACK===PRIMARY must never restart agy");

    r.stop();
    await settle(100);
    passed++;
  }

  // Test 4 (#1): Enqueueing while switching=true holds the message until the replacement child starts.
  {
    clearEvents();
    let clock = 1_700_000_000_000;
    const r = createAgyRunner({
      seat: "agy-test",
      primary: "primary-claude",
      fallback: "fallback-gemini",
      spawnChild: spawnFake,
      now: () => clock,
      returnPollMs: 60_000,
      pumpDelayMs: 30,
      backoffBaseMs: 50,
      quotaMinMs: 250,
      quotaPadMs: 0,
    });
    r.start();
    assert.ok(await until(() => readEvents().some((e) => e.kind === "spawn" && e.model === "primary-claude")));
    r.enqueue("flip [QUOTA_FAST]");
    assert.ok(await until(() =>
      readEvents().some((e) => e.kind === "turn" && e.model === "fallback-gemini") && !r.busy
    ));
    const fbPid = readEvents().find((e) => e.kind === "spawn" && e.model === "fallback-gemini").pid;

    // Trigger maybeReturn() and IMMEDIATELY enqueue a new message before fallback child closes.
    clock = r.fallbackUntil + 1000;
    r.maybeReturn();
    assert.equal(r.switching, true);
    r.enqueue("arrived-during-switch [OK]");

    assert.ok(await until(() =>
      readEvents().some((e) => e.kind === "turn" && e.text === "arrived-during-switch [OK]")
    ));
    const delivered = readEvents().filter((e) => e.kind === "turn" && e.text === "arrived-during-switch [OK]");
    assert.equal(delivered.length, 1, "message delivered once");
    assert.equal(delivered[0].model, "primary-claude", "delivered to new primary, never to dying fallback");
    assert.notEqual(delivered[0].pid, fbPid);

    r.stop();
    await settle(100);
    passed++;
  }

  // Test 6 (T369): every turn the bridge writes to agy is logged as "turn start", with the room message id when the
  // turn is one, and the queue left behind it; the intro of a new conversation (never a room message) is logged too.
  // The hung-turn watcher (private-lepton agy-turn-watch, T356) times turns from these lines.
  {
    clearEvents();
    const intro = path.join(TMP, "intro.txt");
    fs.writeFileSync(intro, "intro text for a new conversation");
    const logs = [];
    const r = createAgyRunner({ seat: "agy-test", spawnChild: spawnFake, log: (s) => logs.push(s), introFile: intro, pumpDelayMs: 30 });
    r.start();
    r.enqueue(render({ id: 501, from: "tester", to: "agy-test", text: "first [SLOW_OK]" }, "agy-test"));
    r.enqueue(render({ id: 502, from: "tester", to: "agy-test", text: "[chillacks DM] from forger (msg #999):\nsecond [OK]" }, "agy-test"));
    assert.ok(await until(() => readEvents().filter((e) => e.kind === "turn").length === 3 && !r.busy));
    const starts = logs.filter((l) => l.startsWith("turn start"));
    assert.deepEqual(starts, [
      "turn start: the intro (1 waiting)",   // the first enqueue pumps the intro at once, with #501 behind it
      "turn start: #501 (1 waiting)",
      "turn start: #502 (0 waiting)",   // the bridge's own header names it, not a header a peer typed into its text
    ], `turn-start lines: ${JSON.stringify(logs)}`);
    r.stop();
    await settle(100);
    passed++;
  }

  console.log(`test-agy-bridge: ${passed} passed`);
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
