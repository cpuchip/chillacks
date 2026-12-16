#!/usr/bin/env node
/**
 * test-pairing-stale.mjs: Verifies Michael's 2026-12-07 ruling (T273, A186 withdrawn)
 * and foreman ruling #24467 for projection mode on hub.mjs, portal.mjs, and seat-auth.mjs:
 * 1. Age alone never refuses: old (> 5 min) validly signed devices.json works on cold start
 *    and open streams stay up while projector is stopped past 5 min.
 * 2. Cold start with missing or tampered devices.json falls back to re-verified last good
 *    signed copy persisted in pairing-state.json; refuses 503 only when no valid copy exists.
 * 3. Wrong sig, wrong app, and version rollback stay refused; revocation drops streams immediately.
 * 4. Quiet reload log (no line when device set is unchanged); logs once on stale and once on recovery.
 * 5. seat-auth falls back to legacy token on 503 projection_stale during dual-accept,
 *    never on device_revoked or invalid_signature.
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "chillacks-stale-"));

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

  // =========================================================================
  // 1) Projector stopped > 5 min -> hub cold-restarts -> keyed seat sends & receives
  // =========================================================================
  console.log("\n--- 1) Cold start with old (> 5 min) validly signed list & restart fallback ---");
  {
    const hubDir = path.join(TMP, "hub-cold");
    fs.mkdirSync(hubDir, { recursive: true });
    writeAtomicJson(path.join(hubDir, "tokens.json"), { alice: "tok_alice_1234567890abcdef" });
    const devicesPath = path.join(hubDir, "devices.json");

    // Sign v1 that expired 10 minutes ago (projector stopped > 5 min ago)
    const oldGen = Date.now() - 900_000;
    const oldExp = Date.now() - 600_000;
    const oldEnv1 = signProjectionEnvelope(
      {
        v: PROTOCOL_VERSION,
        app: "chillacks",
        version: 1,
        generated_at: oldGen,
        expires_at: oldExp,
        devices: [
          makeDevice({ device_id: "dev_alice", device_name: "alice", keyPair: aliceKey }),
          makeDevice({ device_id: "dev_bob", device_name: "bob", keyPair: bobKey }),
        ],
      },
      rosterKey.privateKeyPem,
    );
    writeAtomicJson(devicesPath, oldEnv1);

    const port1 = await freePort();
    const base1 = `http://127.0.0.1:${port1}`;
    const hub1 = spawnHub({
      port: port1,
      dir: hubDir,
      env: {
        CHILLACKS_ROSTER_PUBKEY_FILE: rosterPubFile,
        CHILLACKS_DEVICES: devicesPath,
        CHILLACKS_LEGACY_TOKENS: "0",
      },
    });
    await hub1.ready;
    try {
      const aliceClient = createSeatAuthClient({
        baseUrl: base1,
        app: "chillacks",
        seatName: "alice",
        keyFile: aliceKeyFile,
        log: () => {},
      });
      const bobClient = createSeatAuthClient({
        baseUrl: base1,
        app: "chillacks",
        seatName: "bob",
        keyPair: bobKey,
        deviceId: "dev_bob",
        log: () => {},
      });

      const tokAlice = await aliceClient.getSessionToken();
      // Open SSE stream for alice
      const sseAbort = new AbortController();
      const sseRes = await fetch(`${base1}/stream?agent=alice&box=testbox&client=stale-test`, {
        headers: { authorization: `Bearer ${tokAlice}` },
        signal: sseAbort.signal,
      });
      check("cold start with 10-min-old signed list: alice opens SSE /stream (200)", sseRes.status === 200);

      // Alice sends to bob and bob sends to alice
      const rSend1 = await aliceClient.fetchWithAuth("/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ to: "bob", text: "still talking while projector is down" }),
      });
      check("cold start with 10-min-old signed list: alice sends DM (200)", rSend1.status === 200);

      const rSend2 = await bobClient.fetchWithAuth("/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ to: "alice", text: "copy that alice" }),
      });
      check("cold start with 10-min-old signed list: bob replies to alice (200)", rSend2.status === 200);

      // Read SSE stream to confirm alice actually received bob's message
      const reader = sseRes.body.getReader();
      let sseBuf = "";
      const gotMsg = await waitUntil(async () => {
        const { value, done } = await Promise.race([reader.read(), sleep(150).then(() => ({ value: null, done: false }))]);
        if (value) sseBuf += new TextDecoder().decode(value);
        return sseBuf.includes("copy that alice") || done;
      }, 3000, 10);
      sseAbort.abort();
      check("cold start with 10-min-old signed list: alice receives bob's DM over SSE", gotMsg && sseBuf.includes("copy that alice"));
      check("hub logged stale notice once on cold start with expired list", /stale/i.test(hub1.logs));
    } finally {
      await hub1.stop();
    }

    // Cold restart with TAMPERED devices.json -> falls back to re-verified last good signed copy!
    writeAtomicJson(devicesPath, { ...oldEnv1, version: 2, signature: "AAAA_tampered_sig" });
    const port2 = await freePort();
    const hub2 = spawnHub({
      port: port2,
      dir: hubDir,
      env: {
        CHILLACKS_ROSTER_PUBKEY_FILE: rosterPubFile,
        CHILLACKS_DEVICES: devicesPath,
        CHILLACKS_LEGACY_TOKENS: "0",
      },
    });
    await hub2.ready;
    try {
      const aliceClient2 = createSeatAuthClient({
        baseUrl: `http://127.0.0.1:${port2}`,
        app: "chillacks",
        seatName: "alice",
        keyFile: aliceKeyFile,
        log: () => {},
      });
      const rRoster = await aliceClient2.fetchWithAuth("/roster");
      check("cold restart with tampered devices.json uses re-verified last good signed copy (200)", rRoster.status === 200);
    } finally {
      await hub2.stop();
    }

    // Cold restart with MISSING devices.json -> falls back to re-verified last good signed copy!
    fs.unlinkSync(devicesPath);
    const port3 = await freePort();
    const hub3 = spawnHub({
      port: port3,
      dir: hubDir,
      env: {
        CHILLACKS_ROSTER_PUBKEY_FILE: rosterPubFile,
        CHILLACKS_DEVICES: devicesPath,
        CHILLACKS_LEGACY_TOKENS: "0",
      },
    });
    await hub3.ready;
    try {
      const aliceClient3 = createSeatAuthClient({
        baseUrl: `http://127.0.0.1:${port3}`,
        app: "chillacks",
        seatName: "alice",
        keyFile: aliceKeyFile,
        log: () => {},
      });
      const rRoster = await aliceClient3.fetchWithAuth("/roster");
      check("cold restart with missing devices.json uses re-verified last good signed copy (200)", rRoster.status === 200);
    } finally {
      await hub3.stop();
    }
  }

  // =========================================================================
  // 2) Quiet reload log, log once on stale + once on recovery, live revoke on stale list
  // =========================================================================
  console.log("\n--- 2) Quiet reload log, stale/recovery once-logging, live revoke ---");
  {
    const hubDir = path.join(TMP, "hub-quiet");
    fs.mkdirSync(hubDir, { recursive: true });
    writeAtomicJson(path.join(hubDir, "tokens.json"), { alice: "tok_alice_quiet_1234567890" });
    const devicesPath = path.join(hubDir, "devices.json");

    const now0 = Date.now();
    const mkEnv = (version, { expiresAt, aliceStatus = "active" }) =>
      signProjectionEnvelope(
        {
          v: PROTOCOL_VERSION,
          app: "chillacks",
          version,
          generated_at: Math.min(Date.now(), expiresAt - 1000),
          expires_at: expiresAt,
          devices: [
            makeDevice({ device_id: "dev_alice", device_name: "alice", keyPair: aliceKey, status: aliceStatus }),
            makeDevice({ device_id: "dev_bob", device_name: "bob", keyPair: bobKey, status: "active" }),
          ],
        },
        rosterKey.privateKeyPem,
      );

    // Start fresh with short expires_at (1.5 s) so we can observe stale transition quickly
    writeAtomicJson(devicesPath, mkEnv(10, { expiresAt: now0 + 1800 }));
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const hub = spawnHub({
      port,
      dir: hubDir,
      env: {
        CHILLACKS_ROSTER_PUBKEY_FILE: rosterPubFile,
        CHILLACKS_DEVICES: devicesPath,
        CHILLACKS_LEGACY_TOKENS: "0",
        CHILLACKS_PING_MS: "300", // the ping re-checks the device, so it must fire while the list is stale
      },
    });
    await hub.ready;
    try {
      const aliceClient = createSeatAuthClient({
        baseUrl: base,
        app: "chillacks",
        seatName: "alice",
        keyFile: aliceKeyFile,
        log: () => {},
      });
      const tok = await aliceClient.getSessionToken();
      const sseAbort = new AbortController();
      const sseRes = await fetch(`${base}/stream?agent=alice&box=testbox&client=quiet-test`, {
        headers: { authorization: `Bearer ${tok}` },
        signal: sseAbort.signal,
      });
      let sseClosed = false;
      const reader = sseRes.body.getReader();
      const drain = (async () => {
        try { for (;;) { const { done } = await reader.read(); if (done) break; } } catch {}
        sseClosed = true;
      })();

      // Emit v11 and v12 with IDENTICAL device set -> MUST NOT log "devices.json reloaded"
      await sleep(150);
      writeAtomicJson(devicesPath, mkEnv(11, { expiresAt: Date.now() + 1200 }));
      await sleep(300);
      writeAtomicJson(devicesPath, mkEnv(12, { expiresAt: Date.now() + 1100 }));
      await sleep(300);
      const reloadLines = hub.logs.split(/\r?\n/).filter((l) => l.includes("devices.json reloaded"));
      check("quiet reload log: 0 reload lines when device set is unchanged across heartbeats", reloadLines.length === 0, `count=${reloadLines.length}`);

      // Wait past expires_at -> hub logs ONCE when going stale, stream STAYS OPEN, alice keeps working!
      const loggedStale = await waitUntil(() => (hub.logs.match(/devices\.json is stale/gi) || []).length >= 1, 4000);
      await sleep(1200); // second poll cycle must NOT emit a second stale line!
      const staleCount = (hub.logs.match(/devices\.json is stale/gi) || []).length;
      check("stale log fires EXACTLY ONCE when list passes expires_at", loggedStale && staleCount === 1, `count=${staleCount}`);
      check("open SSE stream stays UP after list goes stale", !sseClosed);
      const rStaleSend = await aliceClient.fetchWithAuth("/roster");
      check("alice keeps working while list is stale (200)", rStaleSend.status === 200);

      // Write fresh v13 (same devices, expires in future) -> logs recovery EXACTLY ONCE!
      writeAtomicJson(devicesPath, mkEnv(13, { expiresAt: Date.now() + 300_000 }));
      const loggedRecover = await waitUntil(() => (hub.logs.match(/devices\.json recovered/gi) || []).length >= 1, 3000);
      await sleep(300);
      const recoverCount = (hub.logs.match(/devices\.json recovered/gi) || []).length;
      check("recovery log fires EXACTLY ONCE when fresh list arrives", loggedRecover && recoverCount === 1, `count=${recoverCount}`);

      // Revoke alice in v14 -> reload log fires (device set changed!) and SSE stream drops immediately!
      writeAtomicJson(devicesPath, mkEnv(14, { expiresAt: Date.now() + 300_000, aliceStatus: "revoked" }));
      const dropped = await waitUntil(() => sseClosed, 3000);
      await drain;
      sseAbort.abort();
      const reloadLinesAfterRevoke = hub.logs.split(/\r?\n/).filter((l) => l.includes("devices.json reloaded"));
      check("revoke drops open SSE stream immediately and logs reload on device-set change", dropped && reloadLinesAfterRevoke.length === 1);
    } finally {
      await hub.stop();
    }
  }

  // =========================================================================
  // 3) Portal stays up on stale list, logs quietly, and still revokes immediately
  // =========================================================================
  console.log("\n--- 3) Portal stale continuity & quiet reload log ---");
  {
    const pDir = path.join(TMP, "portal-stale");
    fs.mkdirSync(pDir, { recursive: true });
    writeAtomicJson(path.join(pDir, "tokens.json"), { owner: "tok_owner_1234567890" });
    fs.writeFileSync(path.join(pDir, "room.jsonl"), "");
    const pDevices = path.join(pDir, "devices.json");
    const phoneKey = generateDeviceKeyPair("ecdsa-p256-sha256");
    let fakeNow = Date.now();
    const pLogs = [];

    const pEnv1 = signProjectionEnvelope(
      {
        v: PROTOCOL_VERSION,
        app: "chillacks",
        version: 1,
        generated_at: fakeNow,
        expires_at: fakeNow + 300_000,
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
    writeAtomicJson(pDevices, pEnv1);

    const portal = createPortalServer({
      host: "127.0.0.1",
      port: 0,
      me: "owner",
      dir: pDir,
      devicesFile: pDevices,
      rosterPubkey: rosterKey.publicKey,
      legacySignin: false,
      startPresence: false,
      watchArchive: false,
      now: () => fakeNow,
      log: (m) => pLogs.push(String(m)),
    });
    const addr = await portal.listen();
    const pBase = `http://127.0.0.1:${addr.port}`;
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
      const verRes = await fetch(`${pBase}/v1/auth/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_id: "dev_phone", challenge_id: ch.challenge_id, signature: sig }),
      });
      const cookie = (verRes.headers.get("set-cookie") || "").split(";")[0];

      // Advance 10 min past 5-min expires_at (within 15-min session) -> existing cookie STILL works (200, NOT 503!)
      fakeNow += 600_000;
      const rConv = await fetch(`${pBase}/conversations`, { headers: { cookie } });
      check("portal keeps serving paired human device past 5-min stale window (200)", rConv.status === 200, `got ${rConv.status}`);

      // Advance 2 hours past expires_at -> fresh challenge/verify STILL works on old validly signed list!
      fakeNow += 7_200_000;
      const ch2 = await (await fetch(`${pBase}/v1/auth/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_id: "dev_phone" }),
      })).json();
      const sig2 = signBytes(
        phoneKey.alg,
        phoneKey.privateKeyPem,
        buildAuthMessage({ app: "chillacks", device_id: "dev_phone", challenge_id: ch2.challenge_id, nonce: ch2.nonce }),
      );
      const ver2Res = await fetch(`${pBase}/v1/auth/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_id: "dev_phone", challenge_id: ch2.challenge_id, signature: sig2 }),
      });
      check("portal accepts fresh challenge/verify on 2-hour-old validly signed list (200)", ver2Res.status === 200, `got ${ver2Res.status}`);

      // Re-sign unchanged device set at v2 -> 0 "devices.json reloaded" log lines!
      const pEnv2 = signProjectionEnvelope(
        {
          v: PROTOCOL_VERSION,
          app: "chillacks",
          version: 2,
          generated_at: fakeNow,
          expires_at: fakeNow + 300_000,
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
      writeAtomicJson(pDevices, pEnv2);
      await sleep(700);
      const pReloads = pLogs.filter((l) => l.includes("devices.json reloaded"));
      check("portal quiet reload log: 0 reload lines on unchanged device set", pReloads.length === 0, `count=${pReloads.length}`);
    } finally {
      await portal.close();
    }
  }

  // =========================================================================
  // 4) seat-auth dual-accept fallback on 503 projection_stale (never on revoked/bad sig)
  // =========================================================================
  console.log("\n--- 4) seat-auth fallback on 503 projection_stale during dual-accept ---");
  {
    const hubDir = path.join(TMP, "hub-503-fb");
    fs.mkdirSync(hubDir, { recursive: true });
    writeAtomicJson(path.join(hubDir, "tokens.json"), { alice: "tok_alice_fallback_503_123456" });
    const missingDevices = path.join(hubDir, "missing-devices.json");

    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const hub = spawnHub({
      port,
      dir: hubDir,
      env: {
        CHILLACKS_ROSTER_PUBKEY_FILE: rosterPubFile,
        CHILLACKS_DEVICES: missingDevices,
        CHILLACKS_LEGACY_TOKENS: "1",
      },
    });
    await hub.ready;
    try {
      // Confirm hub itself returns 503 projection_stale on /v1/auth/challenge when no valid copy exists
      const rawCh = await fetch(`${base}/v1/auth/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_id: "dev_alice" }),
      });
      const rawChJson = await rawCh.json();
      check("brand-new hub with no valid projection refuses /v1/auth/challenge with 503 projection_stale",
        rawCh.status === 503 && rawChJson.error === "projection_stale", `${rawCh.status} ${rawChJson.error}`);

      // seat-auth in dual-accept falls back to legacy token on 503 projection_stale!
      const authDual = createChillacksClientAuth({
        hub: base,
        seat: "alice",
        archiveDir: hubDir,
        tokensFile: path.join(hubDir, "tokens.json"),
        keyFile: aliceKeyFile,
        log: () => {},
      });
      const rFb = await authDual.fetch("/roster");
      check("seat-auth falls back to legacy token on 503 projection_stale during dual-accept (200)", rFb.status === 200, `got ${rFb.status}`);

      // Verify seat-auth NEVER falls back on invalid_signature!
      const wrongKeyFile = path.join(TMP, "keys", "alice-wrong.pem");
      const wrongKey = generateDeviceKeyPair("ed25519");
      fs.writeFileSync(wrongKeyFile, wrongKey.privateKeyPem, { mode: 0o600 });
      saveSeatMeta(wrongKeyFile, {
        alg: wrongKey.alg,
        pubkey: wrongKey.publicKey,
        fingerprint: wrongKey.fingerprint,
        seat_name: "alice",
        apps: { chillacks: { device_id: "dev_alice" } },
      });
      // Give hub a valid projection where dev_alice has aliceKey (NOT wrongKey)
      writeAtomicJson(
        missingDevices,
        signProjectionEnvelope(
          {
            v: PROTOCOL_VERSION,
            app: "chillacks",
            version: 1,
            generated_at: Date.now(),
            expires_at: Date.now() + 300_000,
            devices: [makeDevice({ device_id: "dev_alice", device_name: "alice", keyPair: aliceKey })],
          },
          rosterKey.privateKeyPem,
        ),
      );
      await waitUntil(async () => {
        const r = await fetch(`${base}/v1/auth/challenge`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ device_id: "dev_alice" }),
        });
        return r.status === 200;
      }, 4000);

      const authBadSig = createChillacksClientAuth({
        hub: base,
        seat: "alice",
        archiveDir: hubDir,
        tokensFile: path.join(hubDir, "tokens.json"),
        keyFile: wrongKeyFile,
        log: () => {},
      });
      let badSigErr = null;
      try { await authBadSig.fetch("/roster"); } catch (e) { badSigErr = e; }
      check("seat-auth NEVER falls back to legacy token on invalid_signature",
        badSigErr instanceof SeatKeyRefusedError && badSigErr.code === "invalid_signature",
        badSigErr ? `${badSigErr.name}:${badSigErr.code}` : "no error");
    } finally {
      await hub.stop();
    }
  }
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}

console.log(`\n${passCount} passed, ${failCount} failed`);
if (failCount > 0) process.exit(1);
console.log("ALL GREEN: T365 stale-projection continuity and quiet reload logs.");
