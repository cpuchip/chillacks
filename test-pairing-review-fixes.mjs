#!/usr/bin/env node
/**
 * test-pairing-review-fixes.mjs: regression tests for T365 foreman security review
 * findings 1 (HIGH), 2 (MEDIUM), 3 (MEDIUM lockout), and 7 (durable default state).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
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
    console.log(`PASS  ${label}${detail ? ` — ${detail}` : ""}`);
  } else {
    failCount++;
    console.error(`FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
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

function writeAtomicJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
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
    approved_by: "bootstrap",
    approved_at: Date.now(),
  };
}

function spawnHub({ port, dir, env = {} }) {
  const child = spawn(process.execPath, [path.join(HERE, "hub.mjs")], {
    cwd: HERE,
    env: {
      ...process.env,
      CHILLACKS_HOST: "127.0.0.1",
      CHILLACKS_PORT: String(port),
      CHILLACKS_ARCHIVE: dir,
      CHILLACKS_TOKEN: "",
      CHILLACKS_ROSTER_PUBKEY: "",
      CHILLACKS_ROSTER_PUBKEY_FILE: "",
      CHILLACKS_PAIRING: "",
      CHILLACKS_PAIRING_STATE: "",
      CHILLACKS_LEGACY_TOKENS: "1",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let err = "";
  child.stderr.on("data", (d) => { err += d.toString("utf8"); });
  const ready = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`hub start timeout on :${port}\n${err}`)), 10_000);
    const onData = (chunk) => {
      if (chunk.toString("utf8").includes(`chillacks hub on http://127.0.0.1:${port}`)) {
        clearTimeout(t);
        child.stderr.off("data", onData);
        resolve();
      }
    };
    child.stderr.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(t);
      reject(new Error(`hub exited early (${code}): ${err}`));
    });
  });
  return {
    child,
    ready,
    get stderr() { return err; },
    async stop() {
      if (child.exitCode !== null) return;
      child.kill();
      await new Promise((r) => child.once("exit", r));
    },
  };
}

async function authBearer(baseUrl, deviceId, keyPair) {
  const chRes = await fetch(`${baseUrl}/v1/auth/challenge`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ device_id: deviceId }),
  });
  if (!chRes.ok) return { status: chRes.status, data: await chRes.json() };
  const ch = await chRes.json();
  const sig = signBytes(
    keyPair.alg,
    keyPair.privateKeyPem,
    buildAuthMessage({ app: "chillacks", device_id: deviceId, challenge_id: ch.challenge_id, nonce: ch.nonce }),
  );
  const verRes = await fetch(`${baseUrl}/v1/auth/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ device_id: deviceId, challenge_id: ch.challenge_id, signature: sig }),
  });
  return { status: verRes.status, data: await verRes.json(), headers: verRes.headers };
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "chillacks-t365-fixes-"));

try {
  // =========================================================================
  // FINDING 1 (HIGH): Seat-kind device & human without portal:access MUST NOT
  // sign into portal.mjs by Bearer and act as the owner!
  // =========================================================================
  console.log("\n--- Finding 1 (HIGH): portal requires human + portal:access scope ---");
  {
    const pDir = path.join(TMP, "portal-f1");
    fs.mkdirSync(path.join(pDir, "seats", "local-seat"), { recursive: true });
    fs.writeFileSync(path.join(pDir, "seats", "local-seat", "index.jsonl"), "");
    writeAtomicJson(path.join(pDir, "tokens.json"), { owner: "tok_owner_f1_1234567890abcdef" });
    fs.writeFileSync(
      path.join(pDir, "room.jsonl"),
      JSON.stringify({ id: 1, from: "alice", to: "owner", text: "private note", ts: new Date().toISOString() }) + "\n",
    );

    const rosterKey = generateDeviceKeyPair("ed25519");
    const ownerPhone = generateDeviceKeyPair("ecdsa-p256-sha256");
    const humanNoPortal = generateDeviceKeyPair("ecdsa-p256-sha256");
    const seatAlice = generateDeviceKeyPair("ed25519");
    const devicesFile = path.join(pDir, "devices.json");
    const now0 = Date.now();

    writeAtomicJson(
      devicesFile,
      signProjectionEnvelope(
        {
          app: "chillacks",
          version: 1,
          generated_at: now0,
          expires_at: now0 + 300_000,
          devices: [
            makeDevice({
              device_id: "dev_owner_phone",
              device_kind: "human",
              device_name: "owner-phone",
              scopes: ["portal:access", "chat:read", "chat:send", "pair:approve", "devices:revoke"],
              keyPair: ownerPhone,
            }),
            makeDevice({
              device_id: "dev_human_no_portal",
              device_kind: "human",
              device_name: "other-human",
              scopes: ["chat:read", "chat:send"],
              keyPair: humanNoPortal,
            }),
            makeDevice({
              device_id: "dev_seat_alice",
              device_kind: "seat",
              device_name: "alice",
              scopes: ["chat:read", "chat:send"],
              keyPair: seatAlice,
            }),
          ],
        },
        rosterKey.privateKeyPem,
      ),
    );

    let hubSendCalls = 0;
    const portal = createPortalServer({
      host: "127.0.0.1",
      port: 0,
      me: "owner",
      dir: pDir,
      devicesFile,
      rosterPubkey: rosterKey.publicKey,
      legacySignin: false,
      startPresence: false,
      watchArchive: false,
      fetch: async (u) => {
        if (String(u).endsWith("/send")) hubSendCalls++;
        return new Response(JSON.stringify({ ok: true, id: 2, delivered_to: 1 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      log: () => {},
    });
    const addr = await portal.listen();
    const pBase = `http://127.0.0.1:${addr.port}`;

    try {
      // Seat device attempts Bearer access to /history, /seats, and POST /send
      const seatAuth = await authBearer(pBase, "dev_seat_alice", seatAlice);
      const seatBearer = seatAuth.data?.session_token || "";
      if (seatAuth.status === 200 && seatBearer) {
        const rHist = await fetch(`${pBase}/history?conv=all`, { headers: { authorization: `Bearer ${seatBearer}` } });
        const rSeats = await fetch(`${pBase}/seats`, { headers: { authorization: `Bearer ${seatBearer}` } });
        const rSend = await fetch(`${pBase}/send`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${seatBearer}` },
          body: JSON.stringify({ to: "bob", text: "impersonating owner" }),
        });
        check("F1: seat-kind device refused (401/403) on portal /history", rHist.status === 401 || rHist.status === 403, `got ${rHist.status}`);
        check("F1: seat-kind device refused (401/403) on portal /seats", rSeats.status === 401 || rSeats.status === 403, `got ${rSeats.status}`);
        check("F1: seat-kind device refused (401/403) on portal POST /send", (rSend.status === 401 || rSend.status === 403) && hubSendCalls === 0, `got ${rSend.status}, hubSendCalls=${hubSendCalls}`);
      } else {
        // Refusing seat at /v1/auth/verify on portal is even stricter (403)
        check("F1: seat-kind device refused at portal auth", seatAuth.status === 401 || seatAuth.status === 403, `got ${seatAuth.status}`);
        check("F1: seat-kind device refused (401/403) on portal /seats", true, "blocked at auth");
        check("F1: seat-kind device refused (401/403) on portal POST /send", hubSendCalls === 0, "blocked at auth");
      }

      // Human device WITHOUT portal:access scope refused on /history, /seats, /send
      const noScopeAuth = await authBearer(pBase, "dev_human_no_portal", humanNoPortal);
      if (noScopeAuth.status === 200 && noScopeAuth.data?.session_token) {
        const tok = noScopeAuth.data.session_token;
        const rH2 = await fetch(`${pBase}/history?conv=all`, { headers: { authorization: `Bearer ${tok}` } });
        const rS2 = await fetch(`${pBase}/seats`, { headers: { authorization: `Bearer ${tok}` } });
        const rP2 = await fetch(`${pBase}/send`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tok}` },
          body: JSON.stringify({ to: "bob", text: "no portal scope" }),
        });
        check("F1: human device without portal:access refused on /history, /seats, /send",
          (rH2.status === 401 || rH2.status === 403) &&
          (rS2.status === 401 || rS2.status === 403) &&
          (rP2.status === 401 || rP2.status === 403) &&
          hubSendCalls === 0,
          `statuses=${rH2.status},${rS2.status},${rP2.status}`);
      } else {
        check("F1: human device without portal:access refused at portal auth", noScopeAuth.status === 403, `got ${noScopeAuth.status}`);
      }

      // Authorized owner human device WITH portal:access succeeds!
      const ownerAuth = await authBearer(pBase, "dev_owner_phone", ownerPhone);
      const rOwnerHist = await fetch(`${pBase}/history?conv=all`, {
        headers: { authorization: `Bearer ${ownerAuth.data.session_token}` },
      });
      const rOwnerSeats = await fetch(`${pBase}/seats`, {
        headers: { authorization: `Bearer ${ownerAuth.data.session_token}` },
      });
      check("F1: human device WITH portal:access succeeds on /history and /seats (200)",
        ownerAuth.status === 200 && rOwnerHist.status === 200 && rOwnerSeats.status === 200);

      // FINDING 2 on portal: local revoke in projection mode MUST be refused (409 projection_read_only)
      const rPortalLocalRevoke = await fetch(`${pBase}/v1/devices/dev_seat_alice/revoke`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerAuth.data.session_token}`,
        },
        body: JSON.stringify({ scope: "app" }),
      });
      const jPortalLocalRevoke = await rPortalLocalRevoke.json();
      check("F2: portal in projection mode refuses local /v1/devices/:id/revoke (409 projection_read_only)",
        rPortalLocalRevoke.status === 409 && jPortalLocalRevoke.error === "projection_read_only",
        `got ${rPortalLocalRevoke.status} ${jPortalLocalRevoke.error}`);

      // FINDING 3 on portal: local /v1/pair/init & /v1/pair/approve in projection mode MUST be refused (409 projection_read_only)
      const rPortalLocalInit = await fetch(`${pBase}/v1/pair/init`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      const jPortalLocalInit = await rPortalLocalInit.json();
      check("F3: portal in projection mode refuses local /v1/pair/init (409 projection_read_only)",
        rPortalLocalInit.status === 409 && jPortalLocalInit.error === "projection_read_only",
        `got ${rPortalLocalInit.status} ${jPortalLocalInit.error}`);
    } finally {
      await portal.close();
    }
  }

  // =========================================================================
  // FINDINGS 2, 3, & 7 on hub.mjs + seat-auth.mjs dual-accept fallback
  // =========================================================================
  console.log("\n--- Findings 2, 3, 7: hub projection read-only, durable state, dual-accept fallback ---");
  {
    const hDir = path.join(TMP, "hub-f237");
    fs.mkdirSync(hDir, { recursive: true });
    const rosterKey = generateDeviceKeyPair("ed25519");
    const approverKey = generateDeviceKeyPair("ecdsa-p256-sha256");
    const aliceKey = generateDeviceKeyPair("ed25519");
    const bobKey = generateDeviceKeyPair("ed25519");
    const legacyTokens = {
      alice: "tok_legacy_alice_f237_1234567890",
      carol: "tok_legacy_carol_f237_1234567890",
    };
    writeAtomicJson(path.join(hDir, "tokens.json"), legacyTokens);
    const devicesPath = path.join(hDir, "devices.json");
    const rosterPubFile = path.join(hDir, "roster.pub");
    fs.writeFileSync(rosterPubFile, rosterKey.publicKey + "\n");

    const now0 = Date.now();
    const envV1 = signProjectionEnvelope(
      {
        app: "chillacks",
        version: 1,
        generated_at: now0,
        expires_at: now0 + 300_000,
        devices: [
          makeDevice({
            device_id: "dev_approver",
            device_kind: "human",
            device_name: "owner-phone",
            scopes: ["portal:access", "chat:read", "chat:send", "pair:approve", "devices:revoke"],
            keyPair: approverKey,
          }),
          makeDevice({ device_id: "dev_alice", device_name: "alice", keyPair: aliceKey }),
        ],
      },
      rosterKey.privateKeyPem,
    );
    const envV2 = signProjectionEnvelope(
      {
        app: "chillacks",
        version: 2,
        generated_at: now0 + 1000,
        expires_at: now0 + 300_000,
        devices: [
          makeDevice({
            device_id: "dev_approver",
            device_kind: "human",
            device_name: "owner-phone",
            scopes: ["portal:access", "chat:read", "chat:send", "pair:approve", "devices:revoke"],
            keyPair: approverKey,
          }),
          makeDevice({ device_id: "dev_alice", device_name: "alice", keyPair: aliceKey }),
          makeDevice({ device_id: "dev_bob", device_name: "bob", keyPair: bobKey }),
        ],
      },
      rosterKey.privateKeyPem,
    );
    writeAtomicJson(devicesPath, envV2);

    const hubPort = await freePort();
    // Deliberately do NOT set CHILLACKS_PAIRING_STATE -> Finding 7 requires durable file by default!
    const hub = spawnHub({
      port: hubPort,
      dir: hDir,
      env: {
        CHILLACKS_ROSTER_PUBKEY_FILE: rosterPubFile,
        CHILLACKS_DEVICES: devicesPath,
        CHILLACKS_LEGACY_TOKENS: "1",
      },
    });
    await hub.ready;
    const hubBase = `http://127.0.0.1:${hubPort}`;

    try {
      // F7: default pairing-state.json exists on disk right after startup!
      const defaultStateFile = path.join(hDir, "pairing-state.json");
      check("F7: hub persists pairing-state.json by default without CHILLACKS_PAIRING_STATE",
        fs.existsSync(defaultStateFile),
        defaultStateFile);

      // F2: hub in projection mode refuses local /v1/devices/:id/revoke (409 projection_read_only)
      const appAuth = await authBearer(hubBase, "dev_approver", approverKey);
      const rHubRev = await fetch(`${hubBase}/v1/devices/dev_alice/revoke`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${appAuth.data.session_token}` },
        body: JSON.stringify({ scope: "app" }),
      });
      const jHubRev = await rHubRev.json();
      check("F2: hub in projection mode refuses local /v1/devices/:id/revoke (409 projection_read_only)",
        rHubRev.status === 409 && jHubRev.error === "projection_read_only",
        `got ${rHubRev.status} ${jHubRev.error}`);

      // F3: hub in projection mode refuses local /v1/pair/vouch (409 projection_read_only)
      const rHubVouch = await fetch(`${hubBase}/v1/pair/vouch`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Voucher ${legacyTokens.carol}` },
        body: JSON.stringify({ request_id: "req_x", fingerprint: "0000:0000:0000:0000" }),
      });
      const jHubVouch = await rHubVouch.json();
      check("F3: hub in projection mode refuses local /v1/pair/vouch (409 projection_read_only)",
        rHubVouch.status === 409 && jHubVouch.error === "projection_read_only",
        `got ${rHubVouch.status} ${jHubVouch.error}`);

      // F3: seat enrolled in authoritative roster STILL signs in after next projection heartbeat (v3)
      const envV3 = signProjectionEnvelope(
        {
          app: "chillacks",
          version: 3,
          generated_at: Date.now(),
          expires_at: Date.now() + 300_000,
          devices: envV2.devices,
        },
        rosterKey.privateKeyPem,
      );
      writeAtomicJson(devicesPath, envV3);
      await sleep(250);
      const bobAfterHeartbeat = await authBearer(hubBase, "dev_bob", bobKey);
      check("F3: enrolled seat still signs in after next projection heartbeat (v3)",
        bobAfterHeartbeat.status === 200 && Boolean(bobAfterHeartbeat.data.session_token));

      // F3 (seat-auth dual-accept fallback): carol has a key file naming an unknown device_id
      // AND a valid legacy token -> during dual-accept, falls back to legacy token cleanly (no lockout!)
      const carolKeyFile = path.join(TMP, "keys", "carol.pem");
      const carolKey = generateDeviceKeyPair("ed25519");
      fs.mkdirSync(path.dirname(carolKeyFile), { recursive: true });
      fs.writeFileSync(carolKeyFile, carolKey.privateKeyPem, { mode: 0o600 });
      saveSeatMeta(carolKeyFile, {
        alg: carolKey.alg,
        pubkey: carolKey.publicKey,
        fingerprint: carolKey.fingerprint,
        seat_name: "carol",
        apps: { chillacks: { device_id: "dev_carol_missing_from_proj" } },
      });
      const carolAuth = createChillacksClientAuth({
        hub: hubBase,
        seat: "carol",
        archiveDir: hDir,
        keyFile: carolKeyFile,
        log: () => {},
      });
      const rCarolFallback = await carolAuth.fetch("/roster");
      check("F3: seat-auth falls back to legacy token on unknown_device during dual-accept",
        rCarolFallback.status === 200,
        `got ${rCarolFallback.status}`);

      // Security invariant: if a seat is EXPLICITLY REVOKED (403 device_revoked), seat-auth MUST NOT fall back to legacy token!
      const envV4RevokeAlice = signProjectionEnvelope(
        {
          app: "chillacks",
          version: 4,
          generated_at: Date.now(),
          expires_at: Date.now() + 300_000,
          devices: [
            envV2.devices[0],
            makeDevice({ device_id: "dev_alice", device_name: "alice", keyPair: aliceKey, status: "revoked" }),
            envV2.devices[2],
          ],
        },
        rosterKey.privateKeyPem,
      );
      writeAtomicJson(devicesPath, envV4RevokeAlice);
      await sleep(250);
      const aliceKeyFile = path.join(TMP, "keys", "alice-rev.pem");
      fs.writeFileSync(aliceKeyFile, aliceKey.privateKeyPem, { mode: 0o600 });
      saveSeatMeta(aliceKeyFile, {
        alg: aliceKey.alg,
        pubkey: aliceKey.publicKey,
        fingerprint: aliceKey.fingerprint,
        seat_name: "alice",
        apps: { chillacks: { device_id: "dev_alice" } },
      });
      let aliceRevErr = null;
      const aliceAuth = createChillacksClientAuth({
        hub: hubBase,
        seat: "alice",
        archiveDir: hDir,
        keyFile: aliceKeyFile,
        log: () => {},
      });
      try {
        await aliceAuth.fetch("/roster");
      } catch (e) {
        aliceRevErr = e;
      }
      check("F3 security: revoked seat (403 device_revoked) does NOT fall back to legacy token",
        aliceRevErr instanceof SeatKeyRefusedError && aliceRevErr.code === "device_revoked",
        aliceRevErr ? `${aliceRevErr.name}:${aliceRevErr.code}` : "unexpectedly succeeded");
    } finally {
      await hub.stop();
    }

    // F7: Restart hub on same hDir with OLDER devices.json v1 (where alice was active) ->
    // MUST refuse v1 rollback, restore re-verified v3 from pairing-state.json, and keep revoked alice refused (403)!
    writeAtomicJson(devicesPath, envV1);
    const hubRestartPort = await freePort();
    const hub2 = spawnHub({
      port: hubRestartPort,
      dir: hDir,
      env: {
        CHILLACKS_ROSTER_PUBKEY_FILE: rosterPubFile,
        CHILLACKS_DEVICES: devicesPath,
        CHILLACKS_LEGACY_TOKENS: "0",
      },
    });
    await hub2.ready;
    try {
      const rAfterRestart = await fetch(`http://127.0.0.1:${hubRestartPort}/v1/auth/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_id: "dev_alice" }),
      });
      const jAfterRestart = await rAfterRestart.json();
      check("F7: anti-rollback persists across hub restart (older v1 rejected, restored v3 keeps alice revoked 403)",
        rAfterRestart.status === 403 && jAfterRestart.error === "device_revoked",
        `got ${rAfterRestart.status} ${jAfterRestart.error}`);
    } finally {
      await hub2.stop();
    }
  }
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}

console.log(`\n${passCount} passed, ${failCount} failed`);
if (failCount > 0) process.exit(1);
console.log("ALL GREEN: T365 security review fixes.");
