#!/usr/bin/env node
/* tokens.mjs — mint and list per-agent tokens.
 *
 * Identity is what makes `from` mean anything. Without it, any process on the
 * box can claim to be the foreman, and under the escalation rules a foreman
 * message is direction.
 *
 *   node tokens.mjs add music-steward     # mint (prints the launch line)
 *   node tokens.mjs list                  # names only, never values
 *   node tokens.mjs rm music-steward
 *
 * Tokens live in <archive>/tokens.json, owner-readable, and are NEVER printed
 * by `list` — the launch line from `add` is the one time a value is shown.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

const DIR = process.env.CHILLACKS_ARCHIVE || path.join(os.homedir(), ".stewards", "chillacks");
const FILE = process.env.CHILLACKS_TOKENS || path.join(DIR, "tokens.json");

const load = () => (fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, "utf8")) : {});
const save = (t) => {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(t, null, 2) + "\n", { mode: 0o600 });
};

const [cmd, name, ...rest] = process.argv.slice(2);
const tokens = load();

// A tokens.json that is a PROJECTION of a roster must not be hand-edited: a seat
// minted here is unknown to the roster, and the next projection refuses to run
// rather than drop it (it happened twice in one week). The projector leaves a
// marker beside the file saying who owns it and how to mint; `add` and `rm`
// refuse while the marker exists unless --force is given, and print the marker.
const MANAGED = path.join(path.dirname(FILE), "tokens.managed");
function refuseIfManaged(verb) {
  if (!fs.existsSync(MANAGED) || rest.includes("--force")) return;
  console.error(`tokens.json is managed by a roster; ${verb} the seat there instead (--force to override):`);
  console.error("  " + fs.readFileSync(MANAGED, "utf8").trim().split("\n").join("\n  "));
  process.exit(2);
}

if (cmd === "add") {
  refuseIfManaged("mint");
  if (!name) {
    console.error("usage: tokens.mjs add <agent-name>");
    process.exit(2);
  }
  if (tokens[name]) {
    console.error(`"${name}" already has a token. Remove it first to rotate.`);
    process.exit(2);
  }
  const tok = crypto.randomBytes(24).toString("base64url");
  tokens[name] = tok;
  save(tokens);
  console.log(`minted for "${name}". Launch that session with:\n`);
  console.log(`  $env:CHILLACKS_AGENT="${name}"`);
  console.log(`  $env:CHILLACKS_TOKEN="${tok}"`);
  console.log(`  claude --dangerously-load-development-channels server:chillacks\n`);
  console.log(`Stored in ${FILE} (mode 600). It is not printed again.`);
} else if (cmd === "list") {
  const names = Object.keys(tokens);
  console.log(FILE);
  console.log(names.length ? names.map((n) => `  ${n}`).join("\n") : "  (no agents)");
} else if (cmd === "devices") {
  const devicesFile = process.env.CHILLACKS_DEVICES || path.join(DIR, "devices.json");
  const stateFile = process.env.CHILLACKS_PAIRING_STATE || "";
  const rows = [];
  const seenIds = new Set();
  for (const f of [devicesFile, stateFile].filter(Boolean)) {
    if (!fs.existsSync(f)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(f, "utf8"));
      const list = Array.isArray(parsed.devices) ? parsed.devices : [];
      for (const d of list) {
        if (!d || !d.device_id || seenIds.has(d.device_id)) continue;
        seenIds.add(d.device_id);
        rows.push(d);
      }
    } catch (e) {
      console.error(`warning: could not parse ${f}: ${e.message}`);
    }
  }
  console.log(devicesFile);
  if (!rows.length) {
    console.log("  (no enrolled devices)");
  } else {
    for (const d of rows) {
      const scopes = Array.isArray(d.scopes) ? d.scopes.join(",") : "";
      console.log(
        `  ${d.device_name || "?"}\t${d.device_kind || "?"}\t${d.status || "?"}\t${d.alg || "?"}\t${d.fingerprint || "-"}\t${d.device_id}\t[${scopes}]`,
      );
    }
  }
} else if (cmd === "rm") {
  refuseIfManaged("revoke");
  if (!tokens[name]) {
    console.error(`no token for "${name}"`);
    process.exit(1);
  }
  delete tokens[name];
  save(tokens);
  console.log(`removed "${name}" — that session loses access at its next reconnect`);
} else {
  console.error("usage: tokens.mjs add <name> | list | devices | rm <name>");
  process.exit(2);
}
