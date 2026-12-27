#!/usr/bin/env node
/**
 * check-restart.mjs: read-only restart verification for a chillacks hub.
 *
 * Workflow around a planned hub restart:
 *   1. Just before stopping the hub (in the same minute):
 *        node check-restart.mjs snapshot --out /path/to/before.json [--devices /path/to/devices.json]
 *   2. After the new hub is up and seats have reconnected:
 *        node check-restart.mjs compare --before /path/to/before.json [--archive DIR] [--devices FILE] [--window 60] [--uncertain 5] [--cut ISO]
 *
 * Strictly read-only on the hub, devices.json, room.jsonl, and wakes.jsonl.
 * Never prints tokens, private keys, public keys, fingerprints, or device IDs.
 *
 * Exit code (compare): 0 when all checks are clean, 1 when any seat is missing/changed,
 * any active device lacks chat:read or chat:send, or any message around the cut was missed,
 * is still held, or sits in the uncertain seconds right before the cut.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { oneLine } from "./frame.mjs";
import { createChillacksClientAuth } from "./pairing/seat-auth.mjs";

const SKIP_KINDS = new Set(["claim", "release", "claim-refused", "status", "react"]);

/**
 * Compare two roster objects (before snapshot vs live roster after restart).
 * Flags missing seats, newly appeared seats, auth-mode changes (e.g. key -> token),
 * and stream-count changes (e.g. 2 -> 1). When either side omits `streams` (for
 * example, comparing against an older hub that did not report stream counts),
 * records the seat in `streams_unknown` instead of inventing a count of 1.
 */
export function diffRosters(before, after) {
  const bMembers = new Set(Array.isArray(before?.members) ? before.members : Object.keys(before?.seats || {}));
  const aMembers = new Set(Array.isArray(after?.members) ? after.members : Object.keys(after?.seats || {}));
  const bSeats = before?.seats || {};
  const aSeats = after?.seats || {};

  const missing = [...bMembers].filter((n) => !aMembers.has(n)).sort();
  const added = [...aMembers].filter((n) => !bMembers.has(n)).sort();
  const auth_changed = [];
  const streams_changed = [];
  const streams_unknown = [];
  let unchanged = 0;

  for (const name of [...bMembers].filter((n) => aMembers.has(n)).sort()) {
    const bs = bSeats[name] || {};
    const as = aSeats[name] || {};
    let changed = false;
    if ((bs.auth ?? null) !== (as.auth ?? null)) {
      auth_changed.push({ name, before: bs.auth ?? null, after: as.auth ?? null });
      changed = true;
    }
    const bHasStreams = Number.isInteger(bs.streams);
    const aHasStreams = Number.isInteger(as.streams);
    if (!bHasStreams || !aHasStreams) {
      streams_unknown.push(name);
    } else if (bs.streams !== as.streams) {
      streams_changed.push({ name, before: bs.streams, after: as.streams });
      changed = true;
    }
    if (!changed) unchanged++;
  }

  return { missing, added, auth_changed, streams_changed, streams_unknown, unchanged };
}

/**
 * Read active chillacks entries from devices.json and report ONLY each device's
 * name and whether it holds chat:read and chat:send. Never exposes keys,
 * fingerprints, device IDs, or any other field. An absent file or a file with
 * zero active chillacks devices is reported as not ok (never silently clean).
 */
export function checkDeviceScopes(devicesPath) {
  if (!devicesPath || !fs.existsSync(devicesPath)) {
    return { ok: false, error: `devices file not found: ${devicesPath}`, rows: [], failing: [] };
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(devicesPath, "utf8"));
  } catch (e) {
    return { ok: false, error: `devices file unreadable: ${e.message}`, rows: [], failing: [] };
  }
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.devices) ? raw.devices : null;
  if (!list) {
    return { ok: false, error: "devices file has no devices array", rows: [], failing: [] };
  }
  const rows = [];
  for (const d of list) {
    if (!d || typeof d !== "object") continue;
    if (d.app && d.app !== "chillacks") continue;
    if (d.status && d.status !== "active") continue;
    const name = String(d.device_name || "(unnamed)");
    const scopes = Array.isArray(d.scopes) ? d.scopes : [];
    rows.push({
      name,
      read: scopes.includes("chat:read"),
      send: scopes.includes("chat:send"),
    });
  }
  rows.sort((a, b) => a.name.localeCompare(b.name));
  if (rows.length === 0) {
    return { ok: false, error: "no active chillacks devices found", rows: [], failing: [] };
  }
  const failing = rows.filter((r) => !r.read || !r.send);
  return { ok: failing.length === 0, error: null, rows, failing };
}

/**
 * Read-only audit of messages around a restart against wakes.jsonl.
 * Tolerates torn lines in both files without modifying either.
 *
 * Window bounds:
 * - Without `--cut` (default): starts `windowS` before `before.taken_at` and runs
 *   until the later of `nowMs` (compare time), the latest `since` on the new roster,
 *   or `before.taken_at + windowS`. A woken message is flagged `uncertain` whenever
 *   its wake falls between `before.taken_at - uncertainS` and that recipient's own
 *   `since` on the new roster (or end of window if the recipient has not returned).
 * - With explicit `--cut`: starts `windowS` before `cutMs` and runs to the later of
 *   `cutMs + windowS` or the latest `since` on the new roster; a woken message is
 *   flagged `uncertain` if its wake falls in `[cutMs - uncertainS, cutMs]`.
 *
 * Returns `ok: false` if `room.jsonl` is missing/unreadable or no anchor time exists,
 * so an unchecked archive never reports clean.
 */
export function auditWindowMessages({
  roomFile,
  wakesFile,
  before = {},
  after = {},
  cutMs = NaN,
  nowMs = Date.now(),
  windowS = 60,
  uncertainS = 5,
}) {
  const hasCut = Number.isFinite(cutMs);
  const takenMs = Date.parse(before?.taken_at || "");
  const anchorMs = hasCut ? cutMs : takenMs;
  if (!Number.isFinite(anchorMs)) {
    return {
      ok: false,
      error: "missing snapshot taken_at and no --cut supplied",
      roomMissing: false,
      wakesMissing: false,
      minMs: NaN,
      maxMs: NaN,
      checkedCount: 0,
      items: [],
      tornRoom: 0,
      tornWakes: 0,
    };
  }
  const roomExists = Boolean(roomFile && fs.existsSync(roomFile));
  const wakesExists = Boolean(wakesFile && fs.existsSync(wakesFile));
  if (!roomExists) {
    return {
      ok: false,
      error: `archive file not found: ${roomFile}`,
      roomMissing: true,
      wakesMissing: !wakesExists,
      minMs: NaN,
      maxMs: NaN,
      checkedCount: 0,
      items: [],
      tornRoom: 0,
      tornWakes: 0,
    };
  }

  const woken = new Map(); // to -> Map(id -> latestWakeMs|null)
  const heldSet = new Map(); // to -> Set(id)
  const dropped = new Map(); // to -> Set(id)
  let tornRoom = 0;
  let tornWakes = 0;

  const addAll = (map, to, ids) => {
    if (!Array.isArray(ids) || !ids.length) return;
    let s = map.get(to);
    if (!s) map.set(to, (s = new Set()));
    for (const id of ids) s.add(id);
  };
  const addWoken = (to, ids, wakeMs) => {
    if (!Array.isArray(ids) || !ids.length) return;
    let m = woken.get(to);
    if (!m) woken.set(to, (m = new Map()));
    for (const id of ids) {
      const prev = m.get(id);
      if (prev === undefined || (Number.isFinite(wakeMs) && (!Number.isFinite(prev) || wakeMs > prev))) {
        m.set(id, Number.isFinite(wakeMs) ? wakeMs : null);
      }
    }
  };

  if (wakesExists) {
    const rawW = fs.readFileSync(wakesFile, "utf8");
    for (const line of rawW.split("\n")) {
      if (!line.trim()) continue;
      let w;
      try { w = JSON.parse(line); } catch { tornWakes++; continue; }
      if (!w || !w.to) continue;
      const wMs = Date.parse(w.ts || "");
      if (Array.isArray(w.ids)) addWoken(w.to, w.ids, wMs);
      if (Array.isArray(w.held)) addAll(heldSet, w.to, w.held);
      if (Array.isArray(w.dropped)) addAll(dropped, w.to, w.dropped);
    }
  }

  const allMembers = new Set([
    ...(Array.isArray(before?.members) ? before.members : []),
    ...(Array.isArray(after?.members) ? after.members : []),
  ]);
  const chanMembers = (ch) => {
    const out = new Set();
    for (const src of [before?.channels, after?.channels]) {
      const list = src && Object.hasOwn(src, ch) ? src[ch] : null;
      if (Array.isArray(list)) for (const m of list) out.add(m);
    }
    return out;
  };

  let latestAfterSinceMs = -Infinity;
  for (const info of Object.values(after?.seats || {})) {
    const sMs = Date.parse(info?.since || "");
    if (Number.isFinite(sMs) && sMs > latestAfterSinceMs) latestAfterSinceMs = sMs;
  }

  const minMs = anchorMs - windowS * 1000;
  const maxMs = hasCut
    ? Math.max(cutMs + windowS * 1000, latestAfterSinceMs)
    : Math.max(nowMs, latestAfterSinceMs, anchorMs + windowS * 1000);
  const uncStartMs = anchorMs - uncertainS * 1000;

  const items = [];
  let checkedCount = 0;

  const rawR = fs.readFileSync(roomFile, "utf8");
  for (const line of rawR.split("\n")) {
    if (!line.trim()) continue;
    let m;
    try { m = JSON.parse(line); } catch { tornRoom++; continue; }
    if (!m || !m.id || SKIP_KINDS.has(m.kind)) continue;
    const t = Date.parse(m.ts || "");
    if (!Number.isFinite(t) || t < minMs || t > maxMs) continue;
    checkedCount++;

    let targets;
    let scope;
    if (Array.isArray(m.group) && m.group.length) {
      targets = new Set(m.group);
      scope = `group(${m.group.join(",")})`;
    } else if (m.to) {
      targets = new Set([m.to]);
      scope = `-> ${m.to}`;
    } else if (m.channel) {
      targets = chanMembers(m.channel);
      for (const men of m.mentions || []) targets.add(men);
      scope = `#${m.channel}`;
    } else {
      targets = new Set(allMembers);
      scope = "#all";
    }
    targets.delete(m.from);

    const missed = [];
    const held = [];
    const uncertain = [];
    for (const rec of [...targets].sort()) {
      const recWoken = woken.get(rec);
      const wasWoken = Boolean(recWoken?.has(m.id));
      const wokenAt = wasWoken ? recWoken.get(m.id) : null;
      const wasHeld = Boolean(heldSet.get(rec)?.has(m.id));
      const wasDropped = Boolean(dropped.get(rec)?.has(m.id));
      if (!wasWoken) {
        if (wasHeld && !wasDropped) held.push(rec);
        else missed.push(rec);
      } else {
        const wakeTime = Number.isFinite(wokenAt) ? wokenAt : t;
        if (hasCut) {
          if (wakeTime >= uncStartMs && wakeTime <= cutMs) {
            uncertain.push(rec);
          }
        } else {
          const recSinceMs = Date.parse(after?.seats?.[rec]?.since || "");
          const uncEndMs = Number.isFinite(recSinceMs) ? recSinceMs : maxMs;
          if (wakeTime >= uncStartMs && wakeTime <= uncEndMs) {
            uncertain.push(rec);
          }
        }
      }
    }

    if (missed.length || held.length || uncertain.length) {
      items.push({
        id: m.id,
        ts: m.ts,
        from: m.from,
        scope,
        preview: oneLine(String(m.text || "")).slice(0, 80),
        missed,
        held,
        uncertain,
      });
    }
  }

  return {
    ok: true,
    error: null,
    roomMissing: false,
    wakesMissing: !wakesExists,
    minMs,
    maxMs,
    checkedCount,
    items,
    tornRoom,
    tornWakes,
  };
}

function argVal(argv, flag, fallback = "") {
  const i = argv.indexOf(flag);
  return i !== -1 && i + 1 < argv.length ? argv[i + 1] : fallback;
}

async function fetchRoster({ hub, seat, archiveDir }) {
  const auth = createChillacksClientAuth({
    hub,
    seat,
    archiveDir,
    allowTokenless: true,
    log: (m) => console.error(m),
  });
  const res = await auth.fetch(`${hub.replace(/\/+$/, "")}/roster`, {
    headers: { "content-type": "application/json" },
  });
  if (!res.ok) throw new Error(`GET /roster returned HTTP ${res.status}`);
  return res.json();
}

function printScopes(sc) {
  if (sc.error) {
    console.log(`devices check: ERROR (${sc.error})`);
    return;
  }
  console.log(`devices check (${sc.rows.length} active, ${sc.failing.length} missing a scope):`);
  for (const r of sc.rows) {
    const flag = r.read && r.send ? "ok" : "MISSING";
    console.log(`  ${r.name}: chat:read=${r.read ? "yes" : "no"} chat:send=${r.send ? "yes" : "no"} [${flag}]`);
  }
}

async function main(argv) {
  const cmd = argv[0];
  const hub = argVal(argv, "--hub", process.env.CHILLACKS_HUB || "http://127.0.0.1:8790");
  const seat = argVal(argv, "--seat", process.env.CHILLACKS_AGENT || "");
  const archiveDir = argVal(
    argv,
    "--archive",
    process.env.CHILLACKS_ARCHIVE || path.join(os.homedir(), ".stewards", "chillacks"),
  );
  const devicesPath = argVal(argv, "--devices", process.env.CHILLACKS_DEVICES || path.join(archiveDir, "devices.json"));

  if (cmd === "snapshot") {
    const outPath = argVal(argv, "--out", "");
    if (!outPath) {
      console.error("usage: check-restart.mjs snapshot --out <file> [--hub URL] [--seat NAME] [--devices FILE]");
      process.exitCode = 2;
      return;
    }
    const roster = await fetchRoster({ hub, seat, archiveDir });
    const snap = {
      taken_at: new Date().toISOString(),
      members: roster.members || [],
      seats: roster.seats || {},
      channels: roster.channels || {},
      claims: roster.claims || {},
    };
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(snap, null, 2) + "\n");
    console.log(`snapshot saved to ${outPath} (${snap.members.length} seat(s) present at ${snap.taken_at})`);
    const sc = checkDeviceScopes(devicesPath);
    printScopes(sc);
    if (!sc.ok) process.exitCode = 1;
    return;
  }

  if (cmd === "compare") {
    const beforePath = argVal(argv, "--before", "");
    if (!beforePath) {
      console.error(
        "usage: check-restart.mjs compare --before <snapshot.json> [--hub URL] [--seat NAME] [--archive DIR] [--devices FILE] [--window 60] [--uncertain 5] [--cut ISO]",
      );
      process.exitCode = 2;
      return;
    }
    const before = JSON.parse(fs.readFileSync(beforePath, "utf8"));
    const after = await fetchRoster({ hub, seat, archiveDir });
    const windowS = Number(argVal(argv, "--window", "60"));
    const uncertainS = Number(argVal(argv, "--uncertain", "5"));
    const cutArg = argVal(argv, "--cut", "");
    let cutMs = NaN;
    if (cutArg) {
      cutMs = Date.parse(cutArg);
      if (!Number.isFinite(cutMs)) {
        console.error(`invalid --cut timestamp: ${cutArg}`);
        process.exitCode = 2;
        return;
      }
    }

    let attention = false;

    const rd = diffRosters(before, after);
    console.log(
      `roster diff: unchanged=${rd.unchanged} missing=${rd.missing.length} added=${rd.added.length} ` +
        `auth_changed=${rd.auth_changed.length} streams_changed=${rd.streams_changed.length}` +
        (rd.streams_unknown.length ? ` streams_unknown=${rd.streams_unknown.length}` : ""),
    );
    if (rd.missing.length) {
      attention = true;
      console.log(`  missing: ${rd.missing.join(", ")}`);
    }
    if (rd.added.length) console.log(`  added: ${rd.added.join(", ")}`);
    for (const c of rd.auth_changed) {
      attention = true;
      console.log(`  auth changed: ${c.name} (${c.before} -> ${c.after})`);
    }
    for (const c of rd.streams_changed) {
      attention = true;
      console.log(`  streams changed: ${c.name} (${c.before} -> ${c.after})`);
    }
    if (rd.streams_unknown.length) {
      console.log(`  streams unknown before/after (stream count not reported on one side): ${rd.streams_unknown.join(", ")}`);
    }
    console.log("  Note: roster presence only proves an open stream; each seat must run chillacks_selftest to prove its ear.");

    const sc = checkDeviceScopes(devicesPath);
    printScopes(sc);
    if (!sc.ok) attention = true;

    const roomFile = path.join(archiveDir, "room.jsonl");
    const wakesFile = path.join(archiveDir, "wakes.jsonl");
    const audit = auditWindowMessages({ roomFile, wakesFile, before, after, cutMs, windowS, uncertainS });
    if (!audit.ok) {
      attention = true;
      console.log(`messages check: NOT RUN (${audit.error})`);
    } else {
      const spanDesc = Number.isFinite(cutMs)
        ? `messages within +/-${windowS} s of ${cutArg} (uncertain last ${uncertainS} s before cut)`
        : `messages from ${new Date(audit.minMs).toISOString()} to ${new Date(audit.maxMs).toISOString()} ` +
          `(uncertain from ${uncertainS} s before snapshot until each seat's own reconnect)`;
      console.log(
        `${spanDesc}: checked=${audit.checkedCount} flagged=${audit.items.length}` +
          (audit.wakesMissing ? " (wakes.jsonl not found)" : "") +
          (audit.tornRoom || audit.tornWakes ? ` torn(room=${audit.tornRoom},wakes=${audit.tornWakes})` : ""),
      );
      if (audit.tornRoom > 0) attention = true;
      for (const it of audit.items) {
        attention = true;
        const parts = [];
        if (it.missed.length) parts.push(`missed=[${it.missed.join(",")}]`);
        if (it.held.length) parts.push(`held=[${it.held.join(",")}]`);
        if (it.uncertain.length) parts.push(`uncertain=[${it.uncertain.join(",")}]`);
        console.log(`  #${it.id} ${it.ts} ${it.from} ${it.scope} ${parts.join(" ")} : ${it.preview}`);
      }
    }

    process.exitCode = attention ? 1 : 0;
    return;
  }

  console.error("usage: check-restart.mjs snapshot | compare [options]");
  process.exitCode = 2;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`[check-restart] ${err?.message || err}`);
    process.exitCode = 2;
  });
}
