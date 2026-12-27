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
 * and stream-count changes (e.g. 2 -> 1).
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
  let unchanged = 0;

  for (const name of [...bMembers].filter((n) => aMembers.has(n)).sort()) {
    const bs = bSeats[name] || {};
    const as = aSeats[name] || {};
    let changed = false;
    if ((bs.auth ?? null) !== (as.auth ?? null)) {
      auth_changed.push({ name, before: bs.auth ?? null, after: as.auth ?? null });
      changed = true;
    }
    const bStreams = Number.isInteger(bs.streams) ? bs.streams : 1;
    const aStreams = Number.isInteger(as.streams) ? as.streams : 1;
    if (bStreams !== aStreams) {
      streams_changed.push({ name, before: bStreams, after: aStreams });
      changed = true;
    }
    if (!changed) unchanged++;
  }

  return { missing, added, auth_changed, streams_changed, unchanged };
}

/**
 * Read active chillacks entries from devices.json and report ONLY each device's
 * name and whether it holds chat:read and chat:send. Never exposes keys,
 * fingerprints, device IDs, or any other field.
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
  const failing = rows.filter((r) => !r.read || !r.send);
  return { ok: failing.length === 0, error: null, rows, failing };
}

/**
 * Read-only audit of messages within [cutMs - windowS*1000, cutMs + windowS*1000]
 * against wakes.jsonl. Tolerates torn lines in both files without modifying either.
 *
 * Per-recipient classification:
 * - missed:    no wake (`ids`) and not currently held (or explicitly dropped)
 * - held:      recorded as `held` without a subsequent `ids` wake or `dropped`
 * - uncertain: woken (`ids`), AND message timestamp falls in [cutMs - uncertainS*1000, cutMs]
 *              (socket bytes written just before a hard kill may have been lost on reset)
 */
export function auditWindowMessages({
  roomFile,
  wakesFile,
  before = {},
  after = {},
  cutMs,
  windowS = 60,
  uncertainS = 5,
}) {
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

  if (wakesFile && fs.existsSync(wakesFile)) {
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

  const minMs = cutMs - windowS * 1000;
  const maxMs = cutMs + windowS * 1000;
  const uncStartMs = cutMs - uncertainS * 1000;

  const items = [];
  let checkedCount = 0;

  if (roomFile && fs.existsSync(roomFile)) {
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
          if (wakeTime >= uncStartMs && wakeTime <= cutMs) {
            uncertain.push(rec);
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
  }

  return { checkedCount, items, tornRoom, tornWakes };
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
      process.exit(2);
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
    if (devicesPath && fs.existsSync(devicesPath)) {
      const sc = checkDeviceScopes(devicesPath);
      printScopes(sc);
      if (!sc.ok) process.exit(1);
    }
    return;
  }

  if (cmd === "compare") {
    const beforePath = argVal(argv, "--before", "");
    if (!beforePath) {
      console.error(
        "usage: check-restart.mjs compare --before <snapshot.json> [--hub URL] [--seat NAME] [--archive DIR] [--devices FILE] [--window 60] [--uncertain 5] [--cut ISO]",
      );
      process.exit(2);
    }
    const before = JSON.parse(fs.readFileSync(beforePath, "utf8"));
    const after = await fetchRoster({ hub, seat, archiveDir });
    const windowS = Number(argVal(argv, "--window", "60"));
    const uncertainS = Number(argVal(argv, "--uncertain", "5"));
    const cutIso = argVal(argv, "--cut", before.taken_at || new Date().toISOString());
    const cutMs = Date.parse(cutIso);
    if (!Number.isFinite(cutMs)) {
      console.error(`invalid --cut timestamp: ${cutIso}`);
      process.exit(2);
    }

    let attention = false;

    const rd = diffRosters(before, after);
    console.log(
      `roster diff: unchanged=${rd.unchanged} missing=${rd.missing.length} added=${rd.added.length} ` +
        `auth_changed=${rd.auth_changed.length} streams_changed=${rd.streams_changed.length}`,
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
    console.log("  Note: roster presence only proves an open stream; each seat must run chillacks_selftest to prove its ear.");

    if (devicesPath && fs.existsSync(devicesPath)) {
      const sc = checkDeviceScopes(devicesPath);
      printScopes(sc);
      if (!sc.ok) attention = true;
    } else {
      console.log(`devices check: skipped (${devicesPath} not found)`);
    }

    const roomFile = path.join(archiveDir, "room.jsonl");
    const wakesFile = path.join(archiveDir, "wakes.jsonl");
    const audit = auditWindowMessages({ roomFile, wakesFile, before, after, cutMs, windowS, uncertainS });
    console.log(
      `messages within +/-${windowS} s of ${cutIso} (uncertain last ${uncertainS} s before cut): ` +
        `checked=${audit.checkedCount} flagged=${audit.items.length}` +
        (audit.tornRoom || audit.tornWakes ? ` torn(room=${audit.tornRoom},wakes=${audit.tornWakes})` : ""),
    );
    for (const it of audit.items) {
      attention = true;
      const parts = [];
      if (it.missed.length) parts.push(`missed=[${it.missed.join(",")}]`);
      if (it.held.length) parts.push(`held=[${it.held.join(",")}]`);
      if (it.uncertain.length) parts.push(`uncertain=[${it.uncertain.join(",")}]`);
      console.log(`  #${it.id} ${it.ts} ${it.from} ${it.scope} ${parts.join(" ")} : ${it.preview}`);
    }

    process.exit(attention ? 1 : 0);
  }

  console.error("usage: check-restart.mjs snapshot | compare [options]");
  process.exit(2);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`[check-restart] ${err?.message || err}`);
    process.exit(2);
  });
}
