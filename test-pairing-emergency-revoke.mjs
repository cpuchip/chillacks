#!/usr/bin/env node
/**
 * test-pairing-emergency-revoke.mjs: Item 6 tests (foreman ruling #24480).
 *
 * Verifies:
 * 1. Signed emergency revocation overlay drops an open hub SSE stream and portal /events
 *    stream with NO database running.
 * 2. Database coming back (newer signed devices.json listing seat active) does NOT undo
 *    the overlay revocation.
 * 3. Hub restart keeps the overlay revocation even when revoked-override.json is missing
 *    or tampered on disk (restores last good persisted copy and logs once).
 * 4. Tampered, wrong-type (swapped devices.json), wrong-app, and older-version overlays
 *    are all refused.
 * 5. Dual-accept seat-auth with a valid legacy token refuses with device_revoked and
 *    NEVER falls back to the legacy token.
 * 6. Explicit emergency-restore (higher overlay version removing the device) unlocks it.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import * as pairingCrypto from "./pairing/crypto.mjs";
import {
  PROTOCOL_VERSION,
  buildAuthMessage,
  generateDeviceKeyPair,
  signBytes,
  signProjectionEnvelope,
} from "./pairing/crypto.mjs";
import {
  SeatKeyRefusedError,
  createChillacksClientAuth,
  createSeatAuthClient,
  saveSeatMeta,
} from "./pairing/seat-auth.mjs";
import { createPortalServer } from "./portal.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passCount = 0;
let failCount = 0;
function check(label, cond, detail = "") {
  if (cond) {
    passCount++;
    console.log(`PASS  ${label}${detail ? ` (${detail})` : ""}`);
  } else {
    failCount++;
    console.error(`FAIL  ${label}${detail ? ` (${detail})` : ""}`);
  }
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

async function waitUntil(pred, timeoutMs = 5000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await sleep(stepMs);
  }
  return false;
}

function writeAtomicJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function makeDevice({
  device_id,
  app = "chillacks",
  device_kind = "seat",
  device_name,
  scopes = ["chat:read", "chat:send"],
  keyPair,
  status = "active",
}) {
  return {
    device_id,
    app,
    device_kind,
    device_name,
    scopes,
    alg: keyPair.alg,
    pubkey: keyPair.publicKey,
    fingerprint: keyPair.fingerprint,
    status,
    approved_by: "local-voucher",
    approved_at: Date.now() - 600_000,
  };
}

function spawnHub({ port, dir, env = {} }) {
  const proc = spawn(process.execPath, [path.join(HERE, "hub.mjs")], {
    cwd: HERE,
    env: {
      ...process.env,
      CHILLACKS_HOST: "127.0.0.1",
      CHILLACKS_PORT: String(port),
      CHILLACKS_ARCHIVE: dir,
      CHILLACKS_TOKENS: path.join(dir, "tokens.json"),
      CHILLACKS_TOKEN: "",
      CHILLACKS_ROSTER_PUBKEY: "",
      CHILLACKS_ROSTER_PUBKEY_FILE: "",
      CHILLACKS_PAIRING: "",
      CHILLACKS_PAIRING_STATE: "",
      CHILLACKS_DEVICES: "",
      CHILLACKS_REVOKED_OVERLAY: "",
      CHILLACKS_LEGACY_TOKENS: "1",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  proc.stdout.on("data", (d) => { logs += d.toString("utf8"); });
  proc.stderr.on("data", (d) => { logs += d.toString("utf8"); });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`hub failed to listen:\n${logs}`)), 8000);
    const onData = () => {
      if (logs.includes("chillacks hub on")) {
        clearTimeout(timer);
        resolve();
      }
    };
    proc.stderr.on("data", onData);
    proc.once("exit", (c) => {
      clearTimeout(timer);
      reject(new Error(`hub exited ${c}:\n${logs}`));
    });
  });
  return {
    proc,
    ready,
    get logs() { return logs; },
    async stop() {
      if (proc.exitCode === null) {
        proc.kill();
        await new Promise((r) => proc.once("exit", r));
      }
    },
  };
}

if (typeof pairingCrypto.signRevocationOverlayEnvelope !== "function") {
  console.error("FAIL  pairing/crypto.mjs missing signRevocationOverlayEnvelope");
  process.exit(1);
}

const { signRevocationOverlayEnvelope } = pairingCrypto;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "chillacks-emerg-rev-"));

try {
  const rosterKey = generateDeviceKeyPair("ed25519");
  const rosterPubFile = path.join(TMP, "roster.pub");
  fs.writeFileSync(rosterPubFile, rosterKey.publicKey + "\n");

  const aliceKey = generateDeviceKeyPair("ed25519");
  const bobKey = generateDeviceKeyPair("ed25519");
  const aliceKeyFile = path.join(TMP, "keys", "alice.pem");
  fs.mkdirSync(path.dirname(aliceKeyFile), { recursive: true });
  fs.writeFileSync(aliceKeyFile, aliceKey.privateKeyPem, { mode: 0o600 });
  saveSeatMeta(aliceKeyFile, {
    alg: aliceKey.alg,
    pubkey: aliceKey.publicKey,
    fingerprint: aliceKey.fingerprint,
    seat_name: "alice",
    apps: { chillacks: { device_id: "dev_alice" } },
  });

  const hubDir = path.join(TMP, "hub-emerg");
  fs.mkdirSync(hubDir, { recursive: true });
  writeAtomicJson(path.join(hubDir, "tokens.json"), { alice: "tok_alice_legacy_dual_1234567890" });
  const devicesPath = path.join(hubDir, "devices.json");
  const overlayPath = path.join(hubDir, "revoked-override.json");

  const mkProj = (version, aliceStatus = "active") =>
    signProjectionEnvelope(
      {
        v: PROTOCOL_VERSION,
        app: "chillacks",
        version,
        generated_at: Date.now(),
        expires_at: Date.now() + 300_000,
        devices: [
          makeDevice({ device_id: "dev_alice", device_name: "alice", keyPair: aliceKey, status: aliceStatus }),
          makeDevice({ device_id: "dev_bob", device_name: "bob", keyPair: bobKey, status: "active" }),
        ],
      },
      rosterKey.privateKeyPem,
    );

  writeAtomicJson(devicesPath, mkProj(1, "active"));

  const port1 = await freePort();
  const base1 = `http://127.0.0.1:${port1}`;
  const hub1 = spawnHub({
    port: port1,
    dir: hubDir,
    env: {
      CHILLACKS_ROSTER_PUBKEY_FILE: rosterPubFile,
      CHILLACKS_DEVICES: devicesPath,
      CHILLACKS_REVOKED_OVERLAY: overlayPath,
      CHILLACKS_LEGACY_TOKENS: "1",
      CHILLACKS_PING_MS: "200",
    },
  });
  await hub1.ready;

  const ovV1 = signRevocationOverlayEnvelope(
    {
      v: PROTOCOL_VERSION,
      app: "chillacks",
      version: 1,
      generated_at: Date.now(),
      revoked: [{ device_id: "dev_alice", device_name: "alice", revoked_at: Date.now(), reason: "db-down-emergency" }],
    },
    rosterKey.privateKeyPem,
  );

  try {
    const aliceClient = createSeatAuthClient({
      baseUrl: base1,
      app: "chillacks",
      seatName: "alice",
      keyFile: aliceKeyFile,
      log: () => {},
    });
    const tokAlice = await aliceClient.getSessionToken();

    // Open SSE stream for alice
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${base1}/stream?agent=alice&box=testbox&client=emerg-test`, {
      headers: { authorization: `Bearer ${tokAlice}` },
      signal: sseAbort.signal,
    });
    check("alice opens SSE /stream before emergency revoke (200)", sseRes.status === 200);
    let sseClosed = false;
    const reader = sseRes.body.getReader();
    const drain = (async () => {
      try { for (;;) { const { done } = await reader.read(); if (done) break; } } catch {}
      sseClosed = true;
    })();

    // 0) Issue a /ws-ticket for alice JUST BEFORE the emergency revoke (F4 slip-through scenario!)
    const wsTicketRes = await aliceClient.fetchWithAuth("/ws-ticket", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const wsTicket = await wsTicketRes.json();

    // 1) Write signed emergency revocation overlay v1 (NO DB involved!) -> open SSE stream drops immediately!
    writeAtomicJson(overlayPath, ovV1);
    const dropped = await waitUntil(() => sseClosed, 3000);
    await drain;
    sseAbort.abort();
    check("1) emergency revoke overlay drops open SSE stream immediately without DB", dropped);

    // 1d) F4: connect /ws using the ws-ticket issued just before the revoke -> ping (isPairedDeviceStillValid) MUST drop it!
    const slippedWs = await new Promise((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1",
        port: port1,
        path: "/ws?agent=alice&box=testbox&client=slipped-ws",
        headers: {
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": crypto.randomBytes(16).toString("base64"),
          "sec-websocket-protocol": wsTicket.subprotocols.join(", "),
        },
      });
      req.on("upgrade", (res, socket) => {
        let closed = false;
        socket.on("close", () => { closed = true; });
        socket.on("end", () => { closed = true; });
        socket.on("error", () => { closed = true; });
        resolve({ status: res.statusCode, get closed() { return closed; }, close: () => { try { socket.destroy(); } catch {} } });
      });
      req.on("response", (res) => {
        res.resume();
        resolve({ status: res.statusCode, closed: true, close: () => {} });
      });
      req.on("error", reject);
      req.end();
    });
    const wsCaughtByPing = await waitUntil(() => slippedWs.closed, 2000);
    slippedWs.close();
    check("1d) F4: ws-ticket issued just before revoke is caught and dropped by ping (isPairedDeviceStillValid checks overlay)", wsCaughtByPing);

    const rCached = await fetch(`${base1}/roster`, { headers: { authorization: `Bearer ${tokAlice}` } });
    check("1b) emergency revoked seat's cached Bearer token is immediately rejected (401)", rCached.status === 401);

    const rCh = await fetch(`${base1}/v1/auth/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_id: "dev_alice" }),
    });
    const jCh = await rCh.json();
    check("1c) emergency revoked seat refused 403 device_revoked on /v1/auth/challenge",
      rCh.status === 403 && jCh.error === "device_revoked", `${rCh.status} ${jCh.error}`);

    // 2) DB comes back and emits devices.json v2 saying alice is ACTIVE -> overlay STILL WINS!
    writeAtomicJson(devicesPath, mkProj(2, "active"));
    await sleep(400);
    const rAfterDbBack = await fetch(`${base1}/v1/auth/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_id: "dev_alice" }),
    });
    check("2) DB coming back with devices.json v2 (alice active) does NOT undo overlay revoke (403)",
      rAfterDbBack.status === 403, `got ${rAfterDbBack.status}`);

    // 3) Dual-accept seat-auth with valid legacy token MUST NOT fall back on device_revoked!
    const dualAuth = createChillacksClientAuth({
      hub: base1,
      seat: "alice",
      archiveDir: hubDir,
      tokensFile: path.join(hubDir, "tokens.json"),
      keyFile: aliceKeyFile,
      log: () => {},
    });
    let dualErr = null;
    try { await dualAuth.fetch("/roster"); } catch (e) { dualErr = e; }
    check("3) dual-accept seat-auth NEVER falls back to legacy token when emergency-revoked",
      dualErr instanceof SeatKeyRefusedError && dualErr.code === "device_revoked",
      dualErr ? `${dualErr.name}:${dualErr.code}` : "unexpectedly succeeded");

    // 4) Tampered overlay, wrong-type (swapped devices.json), and wrong-app overlay are ALL refused!
    writeAtomicJson(overlayPath, { ...ovV1, version: 2, revoked: [] });
    await sleep(300);
    writeAtomicJson(overlayPath, mkProj(3, "active")); // swapped devices.json into overlay path!
    await sleep(300);
    const wrongAppOv = signRevocationOverlayEnvelope(
      { v: PROTOCOL_VERSION, app: "muster", version: 2, generated_at: Date.now(), revoked: [] },
      rosterKey.privateKeyPem,
    );
    writeAtomicJson(overlayPath, wrongAppOv);
    await sleep(300);
    const rAfterBadOverlays = await fetch(`${base1}/v1/auth/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_id: "dev_alice" }),
    });
    check("4) tampered, swapped-type, and wrong-app overlays refused; alice stays revoked (403)",
      rAfterBadOverlays.status === 403, `got ${rAfterBadOverlays.status}`);
  } finally {
    await hub1.stop();
  }

  // 5) Hub restart with DELETED revoked-override.json keeps last good overlay from pairing-state.json!
  fs.unlinkSync(overlayPath);
  const port2 = await freePort();
  const base2 = `http://127.0.0.1:${port2}`;
  const hub2 = spawnHub({
    port: port2,
    dir: hubDir,
    env: {
      CHILLACKS_ROSTER_PUBKEY_FILE: rosterPubFile,
      CHILLACKS_DEVICES: devicesPath,
      CHILLACKS_REVOKED_OVERLAY: overlayPath,
      CHILLACKS_LEGACY_TOKENS: "0",
    },
  });
  await hub2.ready;
  try {
    const rRestartMissing = await fetch(`${base2}/v1/auth/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_id: "dev_alice" }),
    });
    check("5) hub restart with missing revoked-override.json keeps persisted overlay (403)",
      rRestartMissing.status === 403, `got ${rRestartMissing.status}`);

    // 6) Explicit emergency-restore (overlay v2 with revoked: []) unlocks alice!
    const ovV2 = signRevocationOverlayEnvelope(
      { v: PROTOCOL_VERSION, app: "chillacks", version: 2, generated_at: Date.now(), revoked: [] },
      rosterKey.privateKeyPem,
    );
    writeAtomicJson(overlayPath, ovV2);
    const restored = await waitUntil(async () => {
      const r = await fetch(`${base2}/v1/auth/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_id: "dev_alice" }),
      });
      return r.status === 200;
    }, 4000);
    check("6) emergency-restore (overlay v2) unlocks alice (200)", restored);

    // 7) Older overlay v1 (rollback) is refused and does NOT re-revoke alice!
    writeAtomicJson(overlayPath, ovV1);
    await sleep(400);
    const rAfterRollback = await fetch(`${base2}/v1/auth/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_id: "dev_alice" }),
    });
    check("7) older overlay v1 rollback is refused; alice stays restored (200)",
      rAfterRollback.status === 200, `got ${rAfterRollback.status}`);
  } finally {
    await hub2.stop();
  }

  // 8) Portal: emergency overlay drops open /events SSE stream immediately and survives devices.json reload!
  const pDir = path.join(TMP, "portal-emerg");
  fs.mkdirSync(pDir, { recursive: true });
  writeAtomicJson(path.join(pDir, "tokens.json"), { owner: "tok_owner_1234567890" });
  fs.writeFileSync(path.join(pDir, "room.jsonl"), "");
  const pDevices = path.join(pDir, "devices.json");
  const pOverlay = path.join(pDir, "revoked-override.json");
  const phoneKey = generateDeviceKeyPair("ecdsa-p256-sha256");

  const mkPortalProj = (version) =>
    signProjectionEnvelope(
      {
        v: PROTOCOL_VERSION,
        app: "chillacks",
        version,
        generated_at: Date.now(),
        expires_at: Date.now() + 300_000,
        devices: [
          makeDevice({
            device_id: "dev_phone",
            device_kind: "human",
            device_name: "owner-phone",
            scopes: ["portal:access", "chat:read", "chat:send"],
            keyPair: phoneKey,
          }),
        ],
      },
      rosterKey.privateKeyPem,
    );
  writeAtomicJson(pDevices, mkPortalProj(1));

  const portal = createPortalServer({
    host: "127.0.0.1",
    port: 0,
    me: "owner",
    dir: pDir,
    devicesFile: pDevices,
    revokedOverlayFile: pOverlay,
    rosterPubkey: rosterKey.publicKey,
    legacySignin: false,
    startPresence: false,
    watchArchive: false,
    log: () => {},
  });
  const pAddr = await portal.listen();
  const pBase = `http://127.0.0.1:${pAddr.port}`;
  try {
    const ch = await (await fetch(`${pBase}/v1/auth/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_id: "dev_phone" }),
    })).json();
    const sig = signBytes(
      phoneKey.alg,
      phoneKey.privateKeyPem,
      buildAuthMessage({ app: "chillacks", device_id: "dev_phone", challenge_id: ch.challenge_id, nonce: ch.nonce }),
    );
    const ver = await fetch(`${pBase}/v1/auth/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_id: "dev_phone", challenge_id: ch.challenge_id, signature: sig }),
    });
    const cookie = (ver.headers.get("set-cookie") || "").split(";")[0];

    const evAbort = new AbortController();
    const evRes = await fetch(`${pBase}/events`, { headers: { cookie }, signal: evAbort.signal });
    let evClosed = false;
    const evReader = evRes.body.getReader();
    const evDrain = (async () => {
      try { for (;;) { const { done } = await evReader.read(); if (done) break; } } catch {}
      evClosed = true;
    })();
    check("8a) portal human device opens /events SSE (200)", evRes.status === 200 && portal.activeWatchers === 1);

    // Emergency-revoke dev_phone on portal
    writeAtomicJson(
      pOverlay,
      signRevocationOverlayEnvelope(
        { v: PROTOCOL_VERSION, app: "chillacks", version: 1, generated_at: Date.now(), revoked: [{ device_id: "dev_phone", revoked_at: Date.now() }] },
        rosterKey.privateKeyPem,
      ),
    );
    const pDropped = await waitUntil(() => evClosed && portal.activeWatchers === 0, 3000);
    await evDrain;
    evAbort.abort();
    check("8b) portal emergency overlay immediately drops /events SSE stream", pDropped);

    // Newer active devices.json v2 does NOT undo portal overlay
    writeAtomicJson(pDevices, mkPortalProj(2));
    await sleep(300);
    const rPCh = await fetch(`${pBase}/v1/auth/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_id: "dev_phone" }),
    });
    check("8c) portal overlay stays enforced after newer active devices.json v2 (403)", rPCh.status === 403);
  } finally {
    await portal.close();
  }
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}

console.log(`\n${passCount} passed, ${failCount} failed`);
if (failCount > 0) process.exit(1);
console.log("ALL GREEN: Item 6 signed emergency revocation overlay.");
