#!/usr/bin/env node
/**
 * seat-tools.mjs: the chillacks tools for a client whose MCP config should hold no token.
 *
 * Starts channel.mjs SPEAK-ONLY for one seat, after finding that seat's token the way the listeners do:
 * CHILLACKS_TOKEN_FILE (a file holding only the token), else the hub box's token store by seat name. The client's
 * own config then names only the seat:
 *
 *     agy mcp add --env CHILLACKS_AGENT=agy-box chillacks node /path/to/seat-tools.mjs
 *
 * The seat's ear is a separate listener (agy-bridge.mjs, codex-bridge.mjs, watch.mjs). Zero dependencies of its own.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultSeatKeyPath, readSeatMeta } from "./pairing/seat-auth.mjs";

const SEAT = process.env.CHILLACKS_AGENT || "";
if (!SEAT) {
  console.error("[seat-tools] CHILLACKS_AGENT is required (the seat name)");
  process.exit(2);
}

// Prefer device-key auth when CHILLACKS_KEY_FILE is explicitly set or when this
// seat has an enrolled key under ~/.stewards/keys/<seat>.pem (zero token in config).
const authMode = String(process.env.CHILLACKS_AUTH_MODE || "").toLowerCase();
let useKeyAuth = false;
if (authMode !== "legacy") {
  if (process.env.CHILLACKS_KEY_FILE) {
    if (!fs.existsSync(process.env.CHILLACKS_KEY_FILE)) {
      console.error(`CHILLACKS_KEY_FILE is set and cannot be read (${process.env.CHILLACKS_KEY_FILE}); refusing to fall back`);
      process.exit(2);
    }
    useKeyAuth = true;
  } else {
    try {
      const candidate = defaultSeatKeyPath(SEAT);
      const meta = fs.existsSync(candidate) ? readSeatMeta(candidate) : null;
      if (meta && (meta.apps?.chillacks?.device_id || meta.device_id || process.env.CHILLACKS_DEVICE_ID)) {
        process.env.CHILLACKS_KEY_FILE = candidate;
        useKeyAuth = true;
      }
    } catch {}
  }
}

if (!useKeyAuth) {
  function readToken() {
    // A token file that was named and cannot be read is fatal: falling through would pick up a token inherited
    // from whoever launched this process, and the hub would then accept this seat's words as that seat's.
    const f = process.env.CHILLACKS_TOKEN_FILE;
    if (f) {
      let t = "";
      try { t = fs.readFileSync(f, "utf8").trim(); } catch {}
      if (!t) {
        console.error(`CHILLACKS_TOKEN_FILE is set and holds no readable token (${f}); refusing to fall back to another token`);
        process.exit(2);
      }
      return t;
    }
    // Several seats of one client can share a user (two agy seats on one box): the client's MCP config is per user,
    // so it names no seat, and each seat's name arrives in the environment its bridge sets. The token then comes
    // from that seat's own folder by convention.
    try {
      const t = fs.readFileSync(path.join(os.homedir(), ".stewards", SEAT, "chillacks.token"), "utf8").trim();
      if (t) return t;
    } catch {}
    const dir = process.env.CHILLACKS_ARCHIVE || path.join(os.homedir(), ".stewards", "chillacks");
    try {
      const d = JSON.parse(fs.readFileSync(process.env.CHILLACKS_TOKENS || path.join(dir, "tokens.json"), "utf8"));
      const v = d[SEAT];
      const t = typeof v === "string" ? v : v && v.token ? v.token : "";
      if (t) return t;
    } catch {}
    return process.env.CHILLACKS_TOKEN || "";
  }
  const token = readToken();
  if (!token) {
    console.error(`[seat-tools] no chillacks token or key for seat ${SEAT}`);
    process.exit(2);
  }
  process.env.CHILLACKS_TOKEN = token;
}
process.env.CHILLACKS_SPEAK_ONLY = "1";
await import(new URL("./channel.mjs", import.meta.url).href);
