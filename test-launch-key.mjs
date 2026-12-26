#!/usr/bin/env node
/**
 * test-launch-key.mjs [folder with launch.ps1]: launch.ps1 starts an agent with a key or a token, and not blindly.
 * Windows with pwsh only (elsewhere it says so and passes). A made-up hub on loopback, a throwaway home folder and key,
 * and a stand-in `claude` that only reports what it was given: no real agent, key or hub is touched.
 */
import { spawn, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url)), target = path.resolve(process.argv[2] || here);
if (process.platform !== "win32" || spawnSync("pwsh", ["-v"]).status !== 0) { console.log("skipped: needs Windows and pwsh"); process.exit(0); }
const home = fs.mkdtempSync(path.join(os.tmpdir(), "launch-key-")), bin = path.join(home, "bin"), keys = path.join(home, ".stewards", "keys");
fs.mkdirSync(bin); fs.mkdirSync(keys, { recursive: true });
fs.writeFileSync(path.join(bin, "claude.cmd"), "@if defined CHILLACKS_TOKEN (echo STARTED agent=%CHILLACKS_AGENT% token=%CHILLACKS_TOKEN%) else (echo STARTED agent=%CHILLACKS_AGENT% token=none)\r\n");
for (const a of ["keyed", "unenrolled"]) {
  execFileSync(process.execPath, [path.join(here, "pairing/seat-auth.mjs"), "keygen", "--seat", a, "--key", path.join(keys, `${a}.pem`)], { stdio: "ignore" });
}
fs.writeFileSync(path.join(keys, "keyed.pem.json"), JSON.stringify({ apps: { chillacks: { device_id: "made-up-device" } } }));
fs.writeFileSync(path.join(keys, "unenrolled.pem.json"), "{}");
const tokens = path.join(home, "tokens.json");
fs.writeFileSync(tokens, JSON.stringify({ tokened: "made-up-token-of-tokened", here: "made-up-token-of-here-0" }));

const known = new Set(Object.values(JSON.parse(fs.readFileSync(tokens, "utf8"))));
const hub = http.createServer((q, r) => {   // knows the two tokens and refuses every key
  if (q.url === "/roster" && known.has(q.headers["x-chillacks-token"])) return r.end(JSON.stringify({ members: ["here"] }));
  r.statusCode = 401; r.end(JSON.stringify({ error: "refused" }));
});
await new Promise((ok) => hub.listen(0, "127.0.0.1", ok));

const run = (args, extra = {}) => new Promise((done) => {
  const env = { ...process.env, USERPROFILE: home, HOME: home, CHILLACKS_TOKENS: tokens, PATH: `${bin};${process.env.PATH}`,
    CHILLACKS_HUB: `http://127.0.0.1:${hub.address().port}`, CHILLACKS_TOKEN: "inherited-from-the-starter", ...extra };
  for (const k of ["CHILLACKS_KEY_FILE", "CHILLACKS_TOKEN_FILE", "CHILLACKS_DEVICE_ID", "CHILLACKS_ARCHIVE", "CHILLACKS_AUTH_MODE"]) delete env[k];
  const p = spawn("pwsh", ["-NoProfile", "-NonInteractive", "-File", path.join(target, "launch.ps1"), ...args, "-WorkDir", home], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
  const t = setTimeout(() => p.kill(), 60_000);
  p.on("close", (code) => { clearTimeout(t); done({ code, out }); });
});
let bad = 0;
const check = (what, ok, show) => { console.log(`${ok ? "  ok  " : "  FAIL"} ${what}${ok ? "" : ` | ${JSON.stringify(show).slice(-400)}`}`); if (!ok) bad++; };

let r = await run(["keyed", "-Force"]);
check("a key and no token: it starts, and inherits no token", r.out.includes("STARTED agent=keyed token=none"), r);
r = await run(["tokened", "-Force"]);
check("a token and no key: it starts with its own token", r.out.includes("STARTED agent=tokened token=made-up-token-of-tokened"), r);
r = await run(["nobody", "-Force"]);
check("neither: it stops", r.code === 1 && r.out.includes("no token for 'nobody'") && !r.out.includes("STARTED"), r);
r = await run(["unenrolled", "-Force"]);
check("a key that was never enrolled does not count: it stops", r.code === 1 && !r.out.includes("STARTED"), r);
r = await run(["keyed"]);
check("the hub does not say who is there: without -Force nothing starts", r.code === 1 && !r.out.includes("STARTED") && r.out.includes("does not tell 'keyed'"), r);
r = await run(["here"]);
check("already in the room: without -Force nothing starts", r.code === 1 && !r.out.includes("STARTED") && r.out.includes("ALREADY"), r);
r = await run(["tokened"]);
check("the room is readable and the agent is not in it: it starts without -Force", r.out.includes("STARTED agent=tokened"), r);
hub.close(); fs.rmSync(home, { recursive: true, force: true });
console.log(bad ? `\n${bad} FAILED` : "\nall 7 passed"); process.exit(bad ? 1 : 0);
