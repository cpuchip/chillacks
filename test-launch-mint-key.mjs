#!/usr/bin/env node
/**
 * test-launch-mint-key.mjs [folder with launch.ps1]: launch.ps1 -Mint on a roster-managed box
 * adds seats with --no-token and enrols a key via hub_tokens.py once (never minting a long-lived
 * legacy hub token). Runs strictly against a throwaway home folder, fake scripts, and a loopback
 * mock hub (127.0.0.1:0). Never touches the live hub, real roster, or real ~/.stewards.
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.resolve(process.argv[2] || here);
if (process.platform !== "win32" || spawnSync("pwsh", ["-v"]).status !== 0) {
  console.log("skipped: needs Windows and pwsh");
  process.exit(0);
}

const FAKE_ROSTER = `import os, pathlib, sys
log = pathlib.Path(os.environ["T_LOG"])
with log.open("a", encoding="utf-8") as f:
    f.write("roster " + " ".join(sys.argv[1:]) + "\\n")
cmd = sys.argv[1]
if cmd == "seat-state":
    if os.environ.get("T_STATE_FAIL"):
        sys.stderr.write("psql failed: db down\\n")
        sys.exit(1)
    print(os.environ.get("T_STATE", "missing"))
    sys.exit(0)
if cmd == "add-seat":
    if "--no-token" not in sys.argv:
        sys.stderr.write("REFUSED: add-seat called without --no-token\\n")
        sys.exit(9)
    print("seat added (no token)")
    sys.exit(0)
if cmd == "render":
    sys.stderr.write("REFUSED: render should not be called by -Mint\\n")
    sys.exit(8)
sys.exit(2)
`;

const FAKE_HUB_TOKENS = `import os, pathlib, subprocess, sys
log = pathlib.Path(os.environ["T_LOG"])
with log.open("a", encoding="utf-8") as f:
    f.write("hub_tokens " + " ".join(sys.argv[1:]) + "\\n")
if os.environ.get("T_ONCE_FAIL"):
    sys.stderr.write("STOPPED, simulated once failure\\n")
    sys.exit(1)
args = sys.argv[1:]
assert args[0] == "once", f"unexpected hub_tokens cmd: {args}"
rest = args[2:]
if rest[:1] == ["--"]:
    rest = rest[1:]
sys.exit(subprocess.run(rest).returncode)
`;

const FAKE_ENROLL = `import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
fs.appendFileSync(process.env.T_LOG, "enroll " + process.argv.slice(2).join(" ") + "\\n");
if (process.env.T_ENROLL_FAIL) {
  console.error("simulated enroll failure");
  process.exit(1);
}
const seat = process.argv[2];
const keysDir = path.join(process.env.USERPROFILE, ".stewards", "keys");
fs.mkdirSync(keysDir, { recursive: true });
const pair = crypto.generateKeyPairSync("ed25519");
const pem = pair.privateKey.export({ format: "pem", type: "pkcs8" });
const pub = pair.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
const keyFile = path.join(keysDir, seat + ".pem");
fs.writeFileSync(keyFile, pem, { mode: 0o600 });
fs.writeFileSync(keyFile + ".json", JSON.stringify({
  v: 1, alg: "ed25519", pubkey: pub, seat_name: seat,
  apps: { chillacks: { device_id: "dev_fake_" + seat } },
}, null, 2) + "\\n", { mode: 0o600 });
console.log(seat + ": dev_fake_" + seat + " enrolled");
`;

// Mock loopback hub that accepts key auth for dev_fake_* unless hubRefuseKey is set.
let hubRefuseKey = false;
const sessions = new Map();
const hub = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    if (req.method === "POST" && req.url === "/v1/auth/challenge") {
      if (hubRefuseKey || !String(body.device_id || "").startsWith("dev_fake_")) {
        res.statusCode = 401;
        return res.end(JSON.stringify({ error: "unknown_device" }));
      }
      return res.end(JSON.stringify({
        challenge_id: "ch_1",
        nonce: crypto.randomBytes(16).toString("hex"),
        app: "chillacks",
      }));
    }
    if (req.method === "POST" && req.url === "/v1/auth/verify") {
      if (hubRefuseKey) {
        res.statusCode = 401;
        return res.end(JSON.stringify({ error: "invalid_signature" }));
      }
      const tok = "sess_" + crypto.randomBytes(8).toString("hex");
      sessions.set(tok, body.device_id);
      return res.end(JSON.stringify({
        session_token: tok,
        expires_at: Date.now() + 600_000,
      }));
    }
    if (req.method === "GET" && req.url === "/roster") {
      const auth = String(req.headers.authorization || "");
      const m = auth.match(/^Bearer\s+(.+)$/);
      if (m && sessions.has(m[1])) {
        return res.end(JSON.stringify({ members: [] }));
      }
      res.statusCode = 401;
      return res.end(JSON.stringify({ error: "refused" }));
    }
    res.statusCode = 404;
    res.end("{}");
  });
});
await new Promise((ok) => hub.listen(0, "127.0.0.1", ok));

async function runCase(name, {
  seat = "freshseat",
  state = "missing",
  extraArgs = ["-Mint"],
  stateFail = false,
  onceFail = false,
  enrollFail = false,
  missingEnroll = false,
  refuseKey = false,
  withCharter = false,
  missingCharter = false,
} = {}) {
  hubRefuseKey = refuseKey;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `launch-mint-${name}-`));
  try {
    const bin = path.join(home, "bin");
    const stew = path.join(home, ".stewards");
    const chillDir = path.join(stew, "chillacks");
    const scripts = path.join(home, "scripts");
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(chillDir, { recursive: true });
    fs.mkdirSync(scripts, { recursive: true });
    fs.writeFileSync(
      path.join(bin, "claude.cmd"),
      "@if defined CHILLACKS_TOKEN (echo STARTED agent=%CHILLACKS_AGENT% token=%CHILLACKS_TOKEN%) else (echo STARTED agent=%CHILLACKS_AGENT% token=none)\r\n"
    );
    const tokensFile = path.join(chillDir, "tokens.json");
    const initialTokens = JSON.stringify({ other: "made-up-token-other-0123456789" }, null, 2) + "\n";
    fs.writeFileSync(tokensFile, initialTokens);
    fs.writeFileSync(path.join(chillDir, "tokens.managed"), "managed\n");

    const logFile = path.join(home, "calls.log");
    fs.writeFileSync(logFile, "");
    const rosterPy = path.join(scripts, "roster.py");
    const hubTokensPy = path.join(scripts, "hub_tokens.py");
    const enrollMjs = path.join(scripts, "enroll-seat-key.mjs");
    fs.writeFileSync(rosterPy, FAKE_ROSTER);
    fs.writeFileSync(hubTokensPy, FAKE_HUB_TOKENS);
    if (!missingEnroll) fs.writeFileSync(enrollMjs, FAKE_ENROLL);

    const args = [seat, ...extraArgs, "-WorkDir", home];
    if (withCharter) {
      const cf = path.join(home, "charter.md");
      fs.writeFileSync(cf, "# Test charter\n");
      args.push("-Charter", cf);
    } else if (missingCharter) {
      args.push("-Charter", path.join(home, "no-such-charter.md"));
    }

    const env = {
      ...process.env,
      USERPROFILE: home,
      HOME: home,
      PATH: `${bin};${process.env.PATH}`,
      CHILLACKS_TOKENS: tokensFile,
      CHILLACKS_HUB: `http://127.0.0.1:${hub.address().port}`,
      BRAIN_CLIENT_ROSTER: rosterPy,
      BRAIN_CLIENT_HUB_TOKENS: hubTokensPy,
      CHILLACKS_ENROLL_SCRIPT: enrollMjs,
      T_LOG: logFile,
      T_STATE: state,
    };
    if (stateFail) env.T_STATE_FAIL = "1";
    if (onceFail) env.T_ONCE_FAIL = "1";
    if (enrollFail) env.T_ENROLL_FAIL = "1";
    for (const k of ["CHILLACKS_TOKEN", "CHILLACKS_KEY_FILE", "CHILLACKS_TOKEN_FILE", "CHILLACKS_DEVICE_ID", "CHILLACKS_ARCHIVE", "CHILLACKS_AUTH_MODE"]) {
      delete env[k];
    }

    const res = await new Promise((done) => {
      const p = spawn("pwsh", ["-NoProfile", "-NonInteractive", "-File", path.join(target, "launch.ps1"), ...args], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (out += d));
      const t = setTimeout(() => p.kill(), 60_000);
      p.on("close", (code) => { clearTimeout(t); done({ code, out }); });
    });

    const calls = fs.readFileSync(logFile, "utf8").split(/\r?\n/).filter(Boolean);
    const tokensUnchanged = fs.readFileSync(tokensFile, "utf8") === initialTokens;
    const keyMetaExists = fs.existsSync(path.join(stew, "keys", `${seat}.pem.json`));
    return { ...res, calls, tokensUnchanged, keyMetaExists };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

let bad = 0, n = 0;
const check = (what, ok, show) => {
  n++;
  console.log(`${ok ? "  ok  " : "  FAIL"} ${what}${ok ? "" : ` | ${JSON.stringify(show).slice(-450)}`}`);
  if (!ok) bad++;
};

let r = await runCase("fresh", { state: "missing", withCharter: true });
check(
  "fresh seat -Mint: seat-state -> add-seat --no-token -> hub_tokens once -> enroll -> hub accepts key -> starts without token",
  r.code === 0 &&
    r.tokensUnchanged &&
    r.keyMetaExists &&
    r.calls.length === 4 &&
    r.calls[0] === "roster seat-state freshseat" &&
    r.calls[1].startsWith("roster add-seat freshseat --no-token ") &&
    r.calls[1].includes("--charter-file") &&
    r.calls[2].startsWith("hub_tokens once freshseat -- node ") &&
    r.calls[3] === "enroll freshseat" &&
    r.out.includes("STARTED agent=freshseat token=none") &&
    r.out.includes("enrolled key"),
  r
);

r = await runCase("no-token", { state: "no-token" });
check(
  "existing no-token seat without key: skips add-seat, enrols via hub_tokens once, starts without token",
  r.code === 0 &&
    r.tokensUnchanged &&
    r.calls.length === 3 &&
    r.calls[0] === "roster seat-state freshseat" &&
    r.calls[1].startsWith("hub_tokens once freshseat -- node ") &&
    r.calls[2] === "enroll freshseat" &&
    r.out.includes("STARTED agent=freshseat token=none"),
  r
);

r = await runCase("legacy-has-token", { state: "has-token" });
check(
  "legacy has-token seat without key: skips add-seat, enrols directly, prints drop note, starts without token",
  r.code === 0 &&
    r.tokensUnchanged &&
    r.calls.length === 2 &&
    r.calls[0] === "roster seat-state freshseat" &&
    r.calls[1] === "enroll freshseat" &&
    r.out.includes("hub_tokens.py drop freshseat") &&
    r.out.includes("STARTED agent=freshseat token=none"),
  r
);

r = await runCase("dry-run", { state: "missing", extraArgs: ["-Mint", "-DryRun"] });
check(
  "-Mint -DryRun on managed box: calls nothing, mentions --no-token and hub_tokens.py once, writes nothing",
  r.code === 0 &&
    r.tokensUnchanged &&
    !r.keyMetaExists &&
    r.calls.length === 0 &&
    r.out.includes("--no-token") &&
    r.out.includes("hub_tokens.py once") &&
    !r.out.includes("STARTED"),
  r
);

r = await runCase("hub-refuses", { state: "missing", refuseKey: true });
check(
  "hub refuses newly enrolled key: without -Force stops loudly and does not start claude",
  r.code === 1 &&
    r.calls.length === 4 &&
    r.calls[3] === "enroll freshseat" &&
    r.out.includes("did not accept") &&
    !r.out.includes("STARTED") &&
    r.tokensUnchanged,
  r
);

r = await runCase("state-fail", { stateFail: true });
check(
  "roster seat-state fails: stops loudly without minting or starting",
  r.code === 1 && r.calls.length === 1 && r.calls[0] === "roster seat-state freshseat" && !r.out.includes("STARTED") && r.tokensUnchanged,
  r
);

r = await runCase("once-fail", { state: "no-token", onceFail: true });
check(
  "hub_tokens once fails: stops loudly without starting",
  r.code === 1 &&
    r.calls.length === 2 &&
    r.calls[0] === "roster seat-state freshseat" &&
    r.calls[1].startsWith("hub_tokens once freshseat") &&
    !r.out.includes("STARTED") &&
    r.tokensUnchanged,
  r
);

r = await runCase("missing-enroll", { missingEnroll: true });
check(
  "missing enroll-seat-key.mjs: refuses cleanly without touching roster or starting",
  r.code === 1 && r.calls.length === 0 && !r.out.includes("STARTED") && r.tokensUnchanged,
  r
);

r = await runCase("missing-charter", { missingCharter: true });
check(
  "missing -Charter file: stops before touching roster",
  r.code === 1 && r.calls.length === 0 && !r.out.includes("STARTED") && r.tokensUnchanged,
  r
);

hub.close();
console.log(bad ? `\n${bad} FAILED` : `\nall ${n} passed`);
process.exit(bad ? 1 : 0);
