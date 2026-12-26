#!/usr/bin/env node
/**
 * agy-midturn-hook.mjs: agy's PreInvocation hook that hands a seat its waiting room messages (see agy-midturn.mjs).
 *
 * In .agents/hooks.json of the folder agy runs in:
 *
 *   { "midturn": { "PreInvocation": [ { "type": "command", "command": "node <path>/agy-midturn-hook.mjs", "timeout": 10 } ] } }
 *
 * It always answers with valid JSON and exit code 0, so a fault here never stops a turn.
 */
import fs from "node:fs";
import { takeWaiting } from "./agy-midturn.mjs";

let texts = [];
try {
  texts = takeWaiting(JSON.parse(fs.readFileSync(0, "utf8")), {
    seat: process.env.CHILLACKS_AGENT || "",
    dir: process.env.AGY_MIDTURN_DIR || "",
    list: process.env.AGY_MIDTURN_LIST || "",
  });
} catch (e) {
  console.error(`agy-midturn-hook: ${e.code || e.name}`);
}
console.log(JSON.stringify(texts.length ? { injectSteps: texts.map((userMessage) => ({ userMessage })) } : {}));
