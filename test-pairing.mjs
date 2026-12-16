#!/usr/bin/env node
/**
 * test-pairing.mjs: T365 House Device Pairing Stage 2 tests & live revocation drill.
 *
 * Covers:
 * 1. Shared pairing/seat-auth.mjs client (keygen, public-only meta, 15m in-memory
 *    session, concurrent refresh dedupe, proactive refresh, 401 retry, cross-app
 *    rejection, foreman alarm on refusal, transient 503 retryable distinction).
 * 2. hub.mjs signed devices.json projection (tampered sig, wrong app, expired
 *    503 projection_stale, anti-rollback), dual-accept + legacy-off cutover,
 *    vouch enrollment (happy path, seat-name mismatch, single-use, 3-bad kill),
 *    tokens.mjs devices, and LIVE revocation drill dropping SSE + WS + watch.mjs.
 * 3. portal.mjs human device pairing (commit-before-reveal, passkey-entry /pending,
 *    trusted approval, HttpOnly dev_ cookie, /events SSE), stale-projection 503,
 *    legacySignin=false refusal, and LIVE revocation drill dropping /events SSE.
 * 4. Optional byte-for-byte parity check across repos via PAIRING_SYNC_REF.
 *
 * All servers bind 127.0.0.1 on ephemeral/free test ports and clean up temp dirs.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  PROTOCOL_VERSION,
  buildAuthMessage,
  buildPopMessage,
  computeCommitment,
  deriveComparisonCode,
  generateDeviceKeyPair,
  normalizeRequestFields,
  randomHex,
  signBytes,
  signProjectionEnvelope,
} from "./pairing/crypto.mjs";
import { PairingStore } from "./pairing/store.mjs";
import { PairingEngine } from "./pairing/protocol.mjs";
import {
  SeatKeyRefusedError,
  SeatTransientAuthError,
  createForemanAlarm,
  createSeatAuthClient,
  ensureSeatKey,
  metaPathForKey,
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

async function openRawWs({ port, headers = {}, subprotocols = [] }) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString("base64");
    const sock = net.createConnection({ host: "127.0.0.1", port });
    const hdrLines = [
      "GET /ws?box=testbox&client=ws-test HTTP/1.1",
      `Host: 127.0.0.1:${port}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`,
      "Sec-WebSocket-Version: 13",
    ];
    if (subprotocols.length) hdrLines.push(`Sec-WebSocket-Protocol: ${subprotocols.join(", ")}`);
    for (const [k, v] of Object.entries(headers)) hdrLines.push(`${k}: ${v}`);
    sock.once("connect", () => sock.write(hdrLines.join("\r\n") + "\r\n\r\n"));
    let buf = Buffer.alloc(0);
    let closed = false;
    let resolveClose;
    const closedPromise = new Promise((r) => { resolveClose = r; });
    sock.on("close", () => { closed = true; resolveClose(); });
    sock.on("error", () => { closed = true; resolveClose(); });
    const onHandshake = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx === -1) return;
      sock.off("data", onHandshake);
      const head = buf.subarray(0, idx).toString("utf8");
      const status = Number(head.split(" ")[1] || 0);
      resolve({
        status,
        head,
        sock,
        get closed() { return closed; },
        closedPromise,
        close() { try { sock.destroy(); } catch {} },
      });
    };
    sock.on("data", onHandshake);
    sock.once("error", reject);
  });
}

async function waitUntil(pred, timeoutMs = 4000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await sleep(stepMs);
  }
  return false;
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "chillacks-t365-"));

try {
  // =========================================================================
  // SECTION 1: Shared pairing/seat-auth.mjs client unit & contract tests
  // =========================================================================
  console.log("\n--- Section 1: shared pairing/seat-auth.mjs client ---");
  {
    const keyFile = path.join(TMP, "keys", "alpha-seat.pem");
    const k1 = ensureSeatKey(keyFile);
    check("keygen creates Ed25519 key with fingerprint", k1.alg === "ed25519" && /^[0-9A-F]{4}(:[0-9A-F]{4}){3}$/.test(k1.fingerprint));
    const k2 = ensureSeatKey(keyFile);
    check("ensureSeatKey does not overwrite existing key without force", k2.fingerprint === k1.fingerprint);
    saveSeatMeta(keyFile, {
      alg: k1.alg,
      pubkey: k1.publicKey,
      fingerprint: k1.fingerprint,
      seat_name: "alpha-seat",
      apps: {
        chillacks: { device_id: "dev_alpha_ch" },
        muster: { device_id: "dev_alpha_mu" },
      },
    });
    const rawMeta = fs.readFileSync(metaPathForKey(keyFile), "utf8");
    check("public meta stores both chillacks and muster device_ids without private key",
      rawMeta.includes("dev_alpha_ch") && rawMeta.includes("dev_alpha_mu") && !rawMeta.includes("PRIVATE KEY"));

    // Mock server with controllable clock, 401 injection, cross-app, 503 stale, and revoke.
    let fakeNow = 1_700_000_000_000;
    const store = new PairingStore();
    const engine = new PairingEngine({
      store,
      app: "chillacks",
      now: () => fakeNow,
      seatSessionTtlMs: 900_000,
      projectionMaxAgeMs: 3_600_000,
    });
    const rosterKey = generateDeviceKeyPair("ed25519");
    const env1 = signProjectionEnvelope(
      {
        app: "chillacks",
        version: 1,
        generated_at: fakeNow,
        expires_at: fakeNow + 3_600_000,
        devices: [makeDevice({ device_id: "dev_alpha_ch", device_name: "alpha-seat", keyPair: k1 })],
      },
      rosterKey.privateKeyPem,
    );
    store.loadSignedProjection(env1, rosterKey.publicKey, { expectedApp: "chillacks", now: fakeNow });

    let challengeCount = 0;
    let forceOne401 = false;
    let forceWrongApp = false;
    let forceStale503 = false;
    const mockSrv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      const send = (code, obj) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      try {
        if (req.url === "/v1/auth/challenge") {
          challengeCount++;
          if (forceStale503) return send(503, { error: "projection_stale", message: "stale" });
          const ch = engine.createAuthChallenge(body);
          if (forceWrongApp) return send(200, { ...ch, app: "other-app" });
          return send(200, ch);
        }
        if (req.url === "/v1/auth/verify") {
          return send(200, engine.verifyAuthChallenge(body));
        }
        if (req.url === "/v1/whoami") {
          if (forceOne401) {
            forceOne401 = false;
            return send(401, { error: "session_expired", message: "expired" });
          }
          const tok = String(req.headers.authorization || "").replace(/^Bearer /, "");
          return send(200, engine.authenticateSession(tok));
        }
        send(404, { error: "not_found" });
      } catch (err) {
        send(err.status || 500, { error: err.code || "err", message: err.message });
      }
    });
    const mockPort = await freePort();
    await new Promise((r) => mockSrv.listen(mockPort, "127.0.0.1", r));
    const mockBase = `http://127.0.0.1:${mockPort}`;

    try {
      const alarms = [];
      const alarmHandler = createForemanAlarm({
        foreman: "workspace-basecamp",
        log: () => {},
        notify: (info) => { alarms.push(info); },
      });
      const client = createSeatAuthClient({
        baseUrl: mockBase,
        app: "chillacks",
        seatName: "alpha-seat",
        keyFile,
        now: () => fakeNow,
        refreshSkewMs: 60_000,
        onKeyRefused: alarmHandler,
        log: () => {},
      });

      // Concurrent getSessionToken coalesces into 1 challenge
      const [t1, t2, t3] = await Promise.all([
        client.getSessionToken(),
        client.getSessionToken(),
        client.getSessionToken(),
      ]);
      check("concurrent getSessionToken coalesces into one challenge", challengeCount === 1 && t1 === t2 && t2 === t3);
      check("15-min session stored strictly in memory (not on disk)",
        !fs.readFileSync(metaPathForKey(keyFile), "utf8").includes(t1));

      // Proactive refresh before expiry
      fakeNow += 850_000; // within 60s skew of 900s expiry
      const t4 = await client.getSessionToken();
      check("proactive refresh before expiry mints fresh token", challengeCount === 2 && t4 !== t1);

      // Transparent refresh on 401
      forceOne401 = true;
      const whoRes = await client.fetchWithAuth("/v1/whoami");
      const whoJson = await whoRes.json();
      check("fetchWithAuth retries once on 401 with fresh session",
        whoRes.status === 200 && whoJson.device_name === "alpha-seat" && challengeCount === 3);

      // Transient 503 projection_stale throws SeatTransientAuthError and does NOT raise permanent refusal alarm
      client.invalidateSession();
      forceStale503 = true;
      let transientErr = null;
      try { await client.getSessionToken(); } catch (e) { transientErr = e; }
      forceStale503 = false;
      check("503 projection_stale raises SeatTransientAuthError without foreman refusal alarm",
        transientErr instanceof SeatTransientAuthError && alarms.length === 0);

      // Cross-app challenge rejection raises SeatKeyRefusedError + foreman alarm
      forceWrongApp = true;
      let crossErr = null;
      try { await client.getSessionToken(); } catch (e) { crossErr = e; }
      forceWrongApp = false;
      check("cross-app challenge refused before signing and alerts foreman",
        crossErr instanceof SeatKeyRefusedError &&
        crossErr.code === "wrong_app" &&
        alarms.length === 1 &&
        alarms[0].foreman === "workspace-basecamp" &&
        alarms[0].seatName === "alpha-seat");

      // Re-auth succeeds cleanly and resets alarm latch
      const t5 = await client.getSessionToken();
      check("client recovers cleanly once server answers for configured app", Boolean(t5));

      // Revoke device -> definitive 403 device_revoked raises second foreman alarm
      const env2 = signProjectionEnvelope(
        {
          app: "chillacks",
          version: 2,
          generated_at: fakeNow,
          expires_at: fakeNow + 3_600_000,
          devices: [makeDevice({ device_id: "dev_alpha_ch", device_name: "alpha-seat", keyPair: k1, status: "revoked" })],
        },
        rosterKey.privateKeyPem,
      );
      store.loadSignedProjection(env2, rosterKey.publicKey, { expectedApp: "chillacks", now: fakeNow });
      client.invalidateSession();
      let revErr = null;
      try { await client.getSessionToken(); } catch (e) { revErr = e; }
      check("revoked seat key throws SeatKeyRefusedError (device_revoked) and fires foreman alarm",
        revErr instanceof SeatKeyRefusedError &&
        revErr.code === "device_revoked" &&
        alarms.length === 2 &&
        alarms[1].code === "device_revoked");
    } finally {
      await new Promise((r) => mockSrv.close(r));
    }
  }

  // =========================================================================
  // SECTION 2: hub.mjs signed devices.json, dual-accept, vouch & LIVE DRILL
  // =========================================================================
  console.log("\n--- Section 2: hub.mjs pairing, projection, vouch & live revocation drill ---");
  {
    const hubDir = path.join(TMP, "hub-stage2");
    fs.mkdirSync(hubDir, { recursive: true });
    const rosterKey = generateDeviceKeyPair("ed25519");
    const aliceKey = generateDeviceKeyPair("ed25519");
    const bobKey = generateDeviceKeyPair("ed25519");
    const carolKey = generateDeviceKeyPair("ed25519");

    // Legacy tokens for dual-accept + vouching
    const legacyTokens = {
      legacy_bob: "tok_legacy_bob_1234567890abcdef",
      vouch_carol: "tok_vouch_carol_1234567890abcdef",
      vouch_dave: "tok_vouch_dave_1234567890abcdef",
    };
    writeAtomicJson(path.join(hubDir, "tokens.json"), legacyTokens);

    const devicesPath = path.join(hubDir, "devices.json");
    const rosterPubFile = path.join(hubDir, "roster.pub");
    fs.writeFileSync(rosterPubFile, rosterKey.publicKey + "\n");

    // Start with a TAMPERED signature first to verify fail-closed startup!
    const badEnv = signProjectionEnvelope(
      {
        app: "chillacks",
        version: 1,
        generated_at: Date.now(),
        expires_at: Date.now() + 300_000,
        devices: [makeDevice({ device_id: "dev_alice", device_name: "alice", keyPair: aliceKey })],
      },
      rosterKey.privateKeyPem,
    );
    badEnv.devices[0].device_name = "mallory"; // tamper after signing
    writeAtomicJson(devicesPath, badEnv);

    const hubPort = await freePort();
    const hub = spawnHub({
      port: hubPort,
      dir: hubDir,
      env: {
        CHILLACKS_ROSTER_PUBKEY_FILE: rosterPubFile,
        CHILLACKS_DEVICES: devicesPath,
        CHILLACKS_LEGACY_TOKENS: "1",
      },
    });
    await hub.ready;
    const hubBase = `http://127.0.0.1:${hubPort}`;

    try {
      // Tampered devices.json -> /v1/auth/challenge fails closed 503 projection_stale
      const rTampered = await fetch(`${hubBase}/v1/auth/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_id: "dev_alice" }),
      });
      check("tampered devices.json fails closed with 503 projection_stale", rTampered.status === 503);

      // Unauthenticated request to /roster gets 401
      const rUnauth = await fetch(`${hubBase}/roster`);
      check("unauthenticated LAN request to hub /roster gets 401", rUnauth.status === 401);

      // Wrong-app signed projection (app="muster") is refused -> still 503
      const wrongAppEnv = signProjectionEnvelope(
        {
          app: "muster",
          version: 1,
          generated_at: Date.now(),
          expires_at: Date.now() + 300_000,
          devices: [makeDevice({ device_id: "dev_alice", app: "muster", device_name: "alice", keyPair: aliceKey })],
        },
        rosterKey.privateKeyPem,
      );
      writeAtomicJson(devicesPath, wrongAppEnv);
      await sleep(350);
      const rWrongApp = await fetch(`${hubBase}/v1/auth/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_id: "dev_alice" }),
      });
      check("wrong-app signed projection is rejected (stays 503)", rWrongApp.status === 503);

      // Write valid signed projection v1 for app="chillacks"
      const now0 = Date.now();
      const validEnv1 = signProjectionEnvelope(
        {
          app: "chillacks",
          version: 1,
          generated_at: now0,
          expires_at: now0 + 300_000,
          devices: [
            makeDevice({ device_id: "dev_alice", device_name: "alice", keyPair: aliceKey }),
            makeDevice({ device_id: "dev_bob", device_name: "bob", keyPair: bobKey }),
          ],
        },
        rosterKey.privateKeyPem,
      );
      writeAtomicJson(devicesPath, validEnv1);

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
      const aliceClient = createSeatAuthClient({
        baseUrl: hubBase,
        app: "chillacks",
        seatName: "alice",
        keyFile: aliceKeyFile,
        log: () => {},
      });

      const reloaded = await waitUntil(async () => {
        try {
          await aliceClient.authenticate();
          return true;
        } catch {
          return false;
        }
      }, 4000);
      check("valid signed devices.json v1 reloads live and authenticates alice", reloaded);

      // tokens.mjs devices prints enrolled devices without secrets
      const tokDevices = spawnSync(process.execPath, [path.join(HERE, "tokens.mjs"), "devices"], {
        env: { ...process.env, CHILLACKS_ARCHIVE: hubDir, CHILLACKS_DEVICES: devicesPath },
        encoding: "utf8",
      });
      check("tokens.mjs devices lists alice and bob fingerprints cleanly",
        tokDevices.status === 0 &&
        tokDevices.stdout.includes("alice") &&
        tokDevices.stdout.includes(aliceKey.fingerprint) &&
        !tokDevices.stdout.includes("PRIVATE KEY"));

      // Dual-accept: legacy_bob (x-chillacks-token) and alice (Bearer pairing session) DM each other
      const rSendLegacy = await fetch(`${hubBase}/send`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-chillacks-token": legacyTokens.legacy_bob },
        body: JSON.stringify({ to: "alice", text: "hello from legacy bob" }),
      });
      const jSendLegacy = await rSendLegacy.json();
      check("dual-accept: legacy seat DMs paired seat alice (known name, not unknown)",
        rSendLegacy.status === 200 && jSendLegacy.ok && !jSendLegacy.unknown);

      const rSendPaired = await aliceClient.fetchWithAuth("/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ to: "legacy_bob", text: "hello from paired alice" }),
      });
      const jSendPaired = await rSendPaired.json();
      check("dual-accept: paired seat alice DMs legacy seat legacy_bob", rSendPaired.status === 200 && jSendPaired.ok);

      const bobStop = new AbortController();
      await fetch(`${hubBase}/stream?agent=legacy_bob`, { headers: { "x-chillacks-token": legacyTokens.legacy_bob }, signal: bobStop.signal });
      const rBobAuth = await (await aliceClient.fetchWithAuth("/roster")).json();
      check("/roster says a legacy seat signed in with a token", rBobAuth.seats?.legacy_bob?.auth === "token", JSON.stringify(rBobAuth.seats?.legacy_bob));
      bobStop.abort();

      // --- LIVE REVOCATION DRILL ON HUB (SSE + WS + watch.mjs) ---
      const aliceToken = await aliceClient.getSessionToken();

      // 1) Open SSE stream for alice
      const sseAbort = new AbortController();
      const sseRes = await fetch(`${hubBase}/stream?agent=alice&box=testbox&client=sse-test`, {
        headers: { authorization: `Bearer ${aliceToken}` },
        signal: sseAbort.signal,
      });
      check("paired seat alice opens SSE /stream with Bearer session", sseRes.status === 200);
      let sseClosed = false;
      const sseReader = sseRes.body.getReader();
      const sseDrain = (async () => {
        try {
          for (;;) {
            const { done } = await sseReader.read();
            if (done) break;
          }
        } catch {}
        sseClosed = true;
      })();

      // 2) Open WebSocket /ws for alice via /ws-ticket
      const wsTicketRes = await aliceClient.fetchWithAuth("/ws-ticket", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const wsTicket = await wsTicketRes.json();
      const wsConn = await openRawWs({ port: hubPort, subprotocols: wsTicket.subprotocols });
      check("paired seat alice opens WS /ws via /ws-ticket", wsTicketRes.status === 200 && wsConn.status === 101);

      // 3) Start watch.mjs --deliver stdout using alice's key file (ZERO tokens!)
      const watchProc = spawn(process.execPath, [path.join(HERE, "watch.mjs"), "--deliver", "stdout"], {
        cwd: HERE,
        env: {
          ...process.env,
          CHILLACKS_AGENT: "alice",
          CHILLACKS_HUB: hubBase,
          CHILLACKS_ARCHIVE: path.join(TMP, "watch-alice-dir"),
          CHILLACKS_KEY_FILE: aliceKeyFile,
          CHILLACKS_TOKEN: "",
          CHILLACKS_TOKEN_FILE: "",
          CHILLACKS_TOKENS: path.join(TMP, "nonexistent-tokens.json"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let watchErr = "";
      watchProc.stderr.on("data", (d) => { watchErr += d.toString("utf8"); });
      const watchExit = new Promise((r) => watchProc.once("exit", (code) => r(code)));
      const watchJoined = await waitUntil(() => watchErr.includes("joined the room"), 4000);
      check("watch.mjs joins hub using device key file (zero static token)", watchJoined);

      // Verify alice is present on /roster
      const rBefore = await (await aliceClient.fetchWithAuth("/roster")).json();
      check("/roster says a paired seat signed in with its key", rBefore.seats?.alice?.auth === "key", JSON.stringify(rBefore.seats?.alice));
      check("alice is present on /roster before revocation", rBefore.members.includes("alice"));

      // REVOKE alice in signed devices.json v2!
      const now2 = Date.now();
      const validEnv2 = signProjectionEnvelope(
        {
          app: "chillacks",
          version: 2,
          generated_at: now2,
          expires_at: now2 + 300_000,
          devices: [
            makeDevice({ device_id: "dev_alice", device_name: "alice", keyPair: aliceKey, status: "revoked" }),
            makeDevice({ device_id: "dev_bob", device_name: "bob", keyPair: bobKey, status: "active" }),
          ],
        },
        rosterKey.privateKeyPem,
      );
      writeAtomicJson(devicesPath, validEnv2);

      const sseDropped = await waitUntil(() => sseClosed, 3000);
      const wsDropped = await waitUntil(() => wsConn.closed, 3000);
      const wCode = await Promise.race([watchExit, sleep(5000).then(() => "still-running")]);
      await sseDrain;
      sseAbort.abort();
      wsConn.close();

      check("LIVE REVOKE DRILL: hub drops alice's open SSE stream within one sync", sseDropped);
      check("LIVE REVOKE DRILL: hub drops alice's open WS stream within one sync", wsDropped);
      check("LIVE REVOKE DRILL: watch.mjs receives key refusal, logs foreman ALARM, and exits 5",
        wCode === 5 && watchErr.includes("ALARM -> workspace-basecamp") && watchErr.includes("device_revoked"));

      // Check alice's old Bearer token is now refused 401 and alice is gone from /roster
      const rAfterAlice = await fetch(`${hubBase}/roster`, { headers: { authorization: `Bearer ${aliceToken}` } });
      check("LIVE REVOKE DRILL: alice's cached Bearer token is immediately rejected (401)", rAfterAlice.status === 401);

      const bobClient = createSeatAuthClient({
        baseUrl: hubBase,
        app: "chillacks",
        seatName: "bob",
        keyPair: bobKey,
        deviceId: "dev_bob",
        log: () => {},
      });
      const rAfterRoster = await (await bobClient.fetchWithAuth("/roster")).json();
      check("LIVE REVOKE DRILL: alice is gone from /roster while bob remains authenticated",
        !rAfterRoster.members.includes("alice"));

      // Anti-rollback: re-delivering older v1 (where alice was active) MUST NOT revive alice!
      writeAtomicJson(devicesPath, validEnv1);
      await sleep(350);
      const rRollback = await fetch(`${hubBase}/v1/auth/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_id: "dev_alice" }),
      });
      check("anti-rollback: older devices.json v1 cannot revive revoked alice", rRollback.status === 403);

      // Old validly signed projection (> 5 min past expires_at) keeps active bob authenticating (200)
      // while revoked alice stays refused (403); age alone never refuses (T273 2026-12-07 ruling).
      const expiredEnv3 = signProjectionEnvelope(
        {
          app: "chillacks",
          version: 3,
          generated_at: Date.now() - 600_000,
          expires_at: Date.now() - 1000,
          devices: [makeDevice({ device_id: "dev_bob", device_name: "bob", keyPair: bobKey, status: "active" })],
        },
        rosterKey.privateKeyPem,
      );
      writeAtomicJson(devicesPath, expiredEnv3);
      await sleep(350);
      const rStaleBob = await fetch(`${hubBase}/v1/auth/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_id: "dev_bob" }),
      });
      check("old validly signed devices.json keeps active bob authenticating (200)", rStaleBob.status === 200);
    } finally {
      await hub.stop();
    }

    // Standalone authoritative hub (CHILLACKS_PAIRING=1, no roster pubkey):
    // local vouch enrollment, durable pairing-state.json persistence, single-use,
    // 3-bad-voucher kill, 429 rate limit, seat-name mismatch, and legacy-off vouch refusal.
    const standDir = path.join(TMP, "hub-standalone");
    fs.mkdirSync(standDir, { recursive: true });
    writeAtomicJson(path.join(standDir, "tokens.json"), legacyTokens);
    const standPort = await freePort();
    const standBase = `http://127.0.0.1:${standPort}`;
    const hubStand = spawnHub({
      port: standPort,
      dir: standDir,
      env: {
        CHILLACKS_PAIRING: "1",
        CHILLACKS_LEGACY_TOKENS: "1",
      },
    });
    await hubStand.ready;
    try {
      const carolKeyFile = path.join(TMP, "keys", "vouch_carol.pem");
      const carolClient = createSeatAuthClient({
        baseUrl: standBase,
        app: "chillacks",
        seatName: "vouch_carol",
        keyFile: carolKeyFile,
        log: () => {},
      });
      const vouchRes = await carolClient.vouchEnroll({ voucherToken: legacyTokens.vouch_carol });
      check("standalone hub: vouchEnroll enrolls vouch_carol with legacy token and verifies 15-min session",
        Boolean(vouchRes.deviceId) && vouchRes.expiresAt > Date.now());

      const rCarolWho = await carolClient.fetchWithAuth("/v1/whoami");
      const jCarolWho = await rCarolWho.json();
      check("standalone hub: vouched seat authenticates to /v1/whoami with 15-min Bearer session",
        rCarolWho.status === 200 && jCarolWho.device_name === "vouch_carol");
      check("standalone hub: durable pairing-state.json persists vouched seat by default",
        fs.existsSync(path.join(standDir, "pairing-state.json")));

      // Single-use voucher: reusing vouch_carol's token for a second key fails (409) [vouch call 2/5]
      const carolSecondClient = createSeatAuthClient({
        baseUrl: standBase,
        app: "chillacks",
        seatName: "vouch_carol",
        keyPair: generateDeviceKeyPair("ed25519"),
        log: () => {},
      });
      let reuseErr = "";
      try { await carolSecondClient.vouchEnroll({ voucherToken: legacyTokens.vouch_carol }); } catch (e) { reuseErr = e.message; }
      check("standalone hub: voucher is single-use (second enrollment refused 409)", reuseErr.includes("409"));

      // 3-bad-voucher kill test [vouch calls 3, 4, 5 of 5/min limit]
      const badKey = generateDeviceKeyPair("ed25519");
      const reqFields = normalizeRequestFields({
        v: PROTOCOL_VERSION,
        app: "chillacks",
        device_kind: "seat",
        device_name: "vouch_dave",
        scopes: ["chat:read", "chat:send"],
        alg: badKey.alg,
        pubkey: badKey.publicKey,
      });
      const rD = randomHex(32);
      const commitD = computeCommitment(reqFields, rD);
      const iRes = await (await fetch(`${standBase}/v1/pair/init`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...reqFields, commit_d: commitD }),
      })).json();
      const popSig = signBytes(badKey.alg, badKey.privateKeyPem, buildPopMessage({ request_id: iRes.request_id, commit_d: commitD, r_d: rD, r_s: iRes.r_s }));
      await fetch(`${standBase}/v1/pair/reveal`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ request_id: iRes.request_id, r_d: rD, pop_sig: popSig }),
      });
      let killStatus = 0;
      let killCode = "";
      for (let attempt = 0; attempt < 3; attempt++) {
        const vr = await fetch(`${standBase}/v1/pair/vouch`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Voucher wrong_token_value_123456" },
          body: JSON.stringify({ request_id: iRes.request_id, fingerprint: badKey.fingerprint }),
        });
        const vj = await vr.json();
        killStatus = vr.status;
        killCode = vj.error;
      }
      check("standalone hub: 3 wrong vouchers permanently kill pending seat request", killStatus === 403 && killCode === "request_killed", `${killStatus} ${killCode}`);

      // 6th vouch in 60s hits per-client vouchRateLimit (429 rate_limited)
      const rRate = await fetch(`${standBase}/v1/pair/vouch`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Voucher ${legacyTokens.vouch_dave}` },
        body: JSON.stringify({ request_id: iRes.request_id, fingerprint: badKey.fingerprint }),
      });
      check("standalone hub: 6th vouch attempt in 60s hits vouchRateLimit (429)", rRate.status === 429);
    } finally {
      await hubStand.stop();
    }

    // Seat-name mismatch check on fresh standalone hub (independent rate-limit bucket)
    const hubMismatchPort = await freePort();
    const hubMis = spawnHub({
      port: hubMismatchPort,
      dir: standDir,
      env: {
        CHILLACKS_PAIRING: "1",
        CHILLACKS_LEGACY_TOKENS: "1",
      },
    });
    await hubMis.ready;
    try {
      const mismatchClient = createSeatAuthClient({
        baseUrl: `http://127.0.0.1:${hubMismatchPort}`,
        app: "chillacks",
        seatName: "bob",
        keyPair: carolKey,
        log: () => {},
      });
      let mismatchErr = "";
      try { await mismatchClient.vouchEnroll({ voucherToken: legacyTokens.vouch_dave }); } catch (e) { mismatchErr = e.message; }
      check("standalone hub: vouch seat-name mismatch refused (403 voucher_seat_mismatch)", mismatchErr.includes("403") && mismatchErr.includes("voucher_seat_mismatch"));
    } finally {
      await hubMis.stop();
    }

    // Legacy-off vouch refusal on standalone hub (CHILLACKS_LEGACY_TOKENS=0)
    const hubStandOffPort = await freePort();
    const hubStandOff = spawnHub({
      port: hubStandOffPort,
      dir: standDir,
      env: {
        CHILLACKS_PAIRING: "1",
        CHILLACKS_LEGACY_TOKENS: "0",
      },
    });
    await hubStandOff.ready;
    try {
      const daveOff = createSeatAuthClient({
        baseUrl: `http://127.0.0.1:${hubStandOffPort}`,
        app: "chillacks",
        seatName: "vouch_dave",
        keyPair: generateDeviceKeyPair("ed25519"),
        log: () => {},
      });
      let offVouchErr = "";
      try { await daveOff.vouchEnroll({ voucherToken: legacyTokens.vouch_dave }); } catch (e) { offVouchErr = e.message; }
      check("legacy-off (CHILLACKS_LEGACY_TOKENS=0): legacy voucher enrollment refused 401", offVouchErr.includes("401"));
    } finally {
      await hubStandOff.stop();
    }

    // Legacy-off cutover check on projection hub: CHILLACKS_LEGACY_TOKENS=0 refuses old tokens while paired seats succeed
    const hubOffPort = await freePort();
    const nowCut = Date.now();
    const cutEnv = signProjectionEnvelope(
      {
        app: "chillacks",
        version: 10,
        generated_at: nowCut,
        expires_at: nowCut + 300_000,
        devices: [makeDevice({ device_id: "dev_bob", device_name: "bob", keyPair: bobKey, status: "active" })],
      },
      rosterKey.privateKeyPem,
    );
    writeAtomicJson(devicesPath, cutEnv);
    const hubOff = spawnHub({
      port: hubOffPort,
      dir: hubDir,
      env: {
        CHILLACKS_ROSTER_PUBKEY_FILE: rosterPubFile,
        CHILLACKS_DEVICES: devicesPath,
        CHILLACKS_LEGACY_TOKENS: "0",
      },
    });
    await hubOff.ready;
    try {
      const rOldTok = await fetch(`http://127.0.0.1:${hubOffPort}/roster`, {
        headers: { "x-chillacks-token": legacyTokens.legacy_bob },
      });
      check("legacy-off (CHILLACKS_LEGACY_TOKENS=0): static x-chillacks-token refused 401", rOldTok.status === 401);

      const bobCut = createSeatAuthClient({
        baseUrl: `http://127.0.0.1:${hubOffPort}`,
        app: "chillacks",
        seatName: "bob",
        keyPair: bobKey,
        deviceId: "dev_bob",
        log: () => {},
      });
      const rNewKey = await bobCut.fetchWithAuth("/roster");
      check("legacy-off (CHILLACKS_LEGACY_TOKENS=0): paired seat bob succeeds 200", rNewKey.status === 200);
    } finally {
      await hubOff.stop();
    }
  }

  // =========================================================================
  // SECTION 3: portal.mjs human device pairing & LIVE REVOCATION DRILL
  // =========================================================================
  console.log("\n--- Section 3: portal.mjs device pairing & live revocation drill ---");
  {
    const pDir = path.join(TMP, "portal-stage2");
    fs.mkdirSync(pDir, { recursive: true });
    writeAtomicJson(path.join(pDir, "tokens.json"), { owner: "tok_portal_owner_1234567890" });
    fs.writeFileSync(
      path.join(pDir, "room.jsonl"),
      JSON.stringify({ id: 1, from: "alice", to: "owner", text: "welcome", ts: new Date().toISOString() }) + "\n",
    );

    const rosterKey = generateDeviceKeyPair("ed25519");
    const trustedPhone = generateDeviceKeyPair("ecdsa-p256-sha256");
    const newBrowser = generateDeviceKeyPair("ecdsa-p256-sha256");
    const pDevicesPath = path.join(pDir, "devices.json");
    let fakeNow = Date.now();

    const pEnv1 = signProjectionEnvelope(
      {
        app: "chillacks",
        version: 1,
        generated_at: fakeNow,
        expires_at: fakeNow + 300_000,
        devices: [
          makeDevice({
            device_id: "dev_phone_trusted",
            device_kind: "human",
            device_name: "owner-phone",
            scopes: ["portal:access", "chat:read", "chat:send", "pair:approve", "devices:revoke"],
            keyPair: trustedPhone,
          }),
        ],
      },
      rosterKey.privateKeyPem,
    );
    writeAtomicJson(pDevicesPath, pEnv1);

    const portal = createPortalServer({
      host: "127.0.0.1",
      port: 0,
      me: "owner",
      dir: pDir,
      devicesFile: pDevicesPath,
      rosterPubkey: rosterKey.publicKey,
      legacySignin: false,
      startPresence: false,
      watchArchive: true,
      now: () => fakeNow,
      log: () => {},
    });
    const addr = await portal.listen();
    const pBase = `http://127.0.0.1:${addr.port}`;

    try {
      // Unpaired machine on LAN gets nothing (401)
      const rAnon = await fetch(`${pBase}/conversations`);
      check("unpaired LAN request to portal /conversations gets 401", rAnon.status === 401);

      // Legacy /signin is disabled when legacySignin=false
      const rLegacySign = await fetch(`${pBase}/signin`);
      check("legacySignin=false refuses /signin (403)", rLegacySign.status === 403);

      // Trusted phone authenticates via /v1/auth/challenge + /v1/auth/verify -> receives HttpOnly dev_ cookie + Bearer token
      const chTrusted = await (await fetch(`${pBase}/v1/auth/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_id: "dev_phone_trusted" }),
      })).json();
      const sigTrusted = signBytes(
        trustedPhone.alg,
        trustedPhone.privateKeyPem,
        buildAuthMessage({ app: "chillacks", device_id: "dev_phone_trusted", challenge_id: chTrusted.challenge_id, nonce: chTrusted.nonce }),
      );
      const verTrustedRes = await fetch(`${pBase}/v1/auth/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_id: "dev_phone_trusted", challenge_id: chTrusted.challenge_id, signature: sigTrusted }),
      });
      const verTrusted = await verTrustedRes.json();
      const trustedCookie = (verTrustedRes.headers.get("set-cookie") || "").split(";")[0];
      check("trusted human device gets HttpOnly dev_ cookie and Bearer session",
        verTrustedRes.status === 200 &&
        trustedCookie.startsWith("chillacks_session=dev_") &&
        verTrustedRes.headers.get("set-cookie").includes("HttpOnly") &&
        verTrustedRes.headers.get("set-cookie").includes("SameSite=Strict"));

      // In projection mode, central house.roster enrolls the new laptop and emits signed devices.json v2
      const pEnv2 = signProjectionEnvelope(
        {
          app: "chillacks",
          version: 2,
          generated_at: fakeNow,
          expires_at: fakeNow + 300_000,
          devices: [
            makeDevice({
              device_id: "dev_phone_trusted",
              device_kind: "human",
              device_name: "owner-phone",
              scopes: ["portal:access", "chat:read", "chat:send", "pair:approve", "devices:revoke"],
              keyPair: trustedPhone,
            }),
            makeDevice({
              device_id: "dev_owner_laptop",
              device_kind: "human",
              device_name: "owner-laptop",
              scopes: ["portal:access", "chat:read", "chat:send"],
              keyPair: newBrowser,
            }),
          ],
        },
        rosterKey.privateKeyPem,
      );
      writeAtomicJson(pDevicesPath, pEnv2);

      // New browser authenticates via challenge/verify once v2 reloads and opens /events SSE stream with its HttpOnly cookie
      let chLaptop = null;
      const laptopLoaded = await waitUntil(async () => {
        const r = await fetch(`${pBase}/v1/auth/challenge`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ device_id: "dev_owner_laptop" }),
        });
        if (r.status === 200) {
          chLaptop = await r.json();
          return true;
        }
        return false;
      }, 4000);
      check("signed devices.json v2 reloads live on portal and unlocks owner-laptop", laptopLoaded);

      const sigLaptop = signBytes(
        newBrowser.alg,
        newBrowser.privateKeyPem,
        buildAuthMessage({ app: "chillacks", device_id: "dev_owner_laptop", challenge_id: chLaptop.challenge_id, nonce: chLaptop.nonce }),
      );
      const verLaptopRes = await fetch(`${pBase}/v1/auth/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_id: "dev_owner_laptop", challenge_id: chLaptop.challenge_id, signature: sigLaptop }),
      });
      const laptopCookie = (verLaptopRes.headers.get("set-cookie") || "").split(";")[0];

      const rConvs = await fetch(`${pBase}/conversations`, { headers: { cookie: laptopCookie } });
      check("paired laptop cookie accesses portal /conversations (200)", rConvs.status === 200);

      // Open /events SSE stream with laptop cookie
      const evAbort = new AbortController();
      const evRes = await fetch(`${pBase}/events`, {
        headers: { cookie: laptopCookie },
        signal: evAbort.signal,
      });
      check("paired laptop opens portal /events SSE stream (200)", evRes.status === 200 && portal.activeWatchers === 1);
      let evClosed = false;
      const evReader = evRes.body.getReader();
      const evDrain = (async () => {
        try {
          for (;;) {
            const { done } = await evReader.read();
            if (done) break;
          }
        } catch {}
        evClosed = true;
      })();

      // LIVE PORTAL REVOCATION DRILL: signed devices.json v3 revokes the laptop!
      const pEnv3 = signProjectionEnvelope(
        {
          app: "chillacks",
          version: 3,
          generated_at: fakeNow,
          expires_at: fakeNow + 300_000,
          devices: [
            makeDevice({
              device_id: "dev_phone_trusted",
              device_kind: "human",
              device_name: "owner-phone",
              scopes: ["portal:access", "chat:read", "chat:send", "pair:approve", "devices:revoke"],
              keyPair: trustedPhone,
            }),
            makeDevice({
              device_id: "dev_owner_laptop",
              device_kind: "human",
              device_name: "owner-laptop",
              scopes: ["portal:access", "chat:read", "chat:send"],
              keyPair: newBrowser,
              status: "revoked",
            }),
          ],
        },
        rosterKey.privateKeyPem,
      );
      writeAtomicJson(pDevicesPath, pEnv3);

      const portalStreamDropped = await waitUntil(() => evClosed && portal.activeWatchers === 0, 3000);
      await evDrain;
      evAbort.abort();
      check("LIVE PORTAL REVOKE DRILL: devices.json reload immediately drops laptop /events stream", portalStreamDropped);

      const rRevokedLaptop = await fetch(`${pBase}/conversations`, { headers: { cookie: laptopCookie } });
      check("LIVE PORTAL REVOKE DRILL: revoked laptop cookie immediately rejected (401)", rRevokedLaptop.status === 401);

      // Stale projection on portal (> 5 min past expires_at, within 15-min session) keeps trusted device working (200)
      fakeNow += 400_000; // past expires_at, within 15-min session TTL
      const rStalePortal = await fetch(`${pBase}/conversations`, { headers: { cookie: trustedCookie } });
      check("stale projection on portal keeps active trusted device working (200)", rStalePortal.status === 200);
    } finally {
      await portal.close();
    }

    // Standalone authoritative portal (pairingEnabled=true, no rosterPubkey):
    // commit-before-reveal, passkey-entry /pending (no comparison_code), and trusted 6-digit approval.
    const pStandDir = path.join(TMP, "portal-standalone");
    fs.mkdirSync(pStandDir, { recursive: true });
    writeAtomicJson(path.join(pStandDir, "tokens.json"), { owner: "tok_portal_owner_1234567890" });
    fs.writeFileSync(
      path.join(pStandDir, "room.jsonl"),
      JSON.stringify({ id: 1, from: "alice", to: "owner", text: "welcome", ts: new Date().toISOString() }) + "\n",
    );
    const pStandState = path.join(pStandDir, "portal-pairing-state.json");
    const seedStore = new PairingStore({ persistPath: pStandState });
    seedStore.saveDevice(
      makeDevice({
        device_id: "dev_phone_trusted",
        device_kind: "human",
        device_name: "owner-phone",
        scopes: ["portal:access", "chat:read", "chat:send", "pair:approve", "devices:revoke"],
        keyPair: trustedPhone,
      }),
    );

    const portalStand = createPortalServer({
      host: "127.0.0.1",
      port: 0,
      me: "owner",
      dir: pStandDir,
      pairingEnabled: true,
      pairingStateFile: pStandState,
      legacySignin: false,
      startPresence: false,
      watchArchive: false,
      log: () => {},
    });
    const standAddr = await portalStand.listen();
    const pStandBase = `http://127.0.0.1:${standAddr.port}`;
    try {
      const chT = await (await fetch(`${pStandBase}/v1/auth/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_id: "dev_phone_trusted" }),
      })).json();
      const sigT = signBytes(
        trustedPhone.alg,
        trustedPhone.privateKeyPem,
        buildAuthMessage({ app: "chillacks", device_id: "dev_phone_trusted", challenge_id: chT.challenge_id, nonce: chT.nonce }),
      );
      const verT = await (await fetch(`${pStandBase}/v1/auth/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_id: "dev_phone_trusted", challenge_id: chT.challenge_id, signature: sigT }),
      })).json();

      const standLaptopKey = generateDeviceKeyPair("ecdsa-p256-sha256");
      const browserReq = normalizeRequestFields({
        v: PROTOCOL_VERSION,
        app: "chillacks",
        device_kind: "human",
        device_name: "owner-laptop",
        scopes: ["portal:access", "chat:read", "chat:send"],
        alg: standLaptopKey.alg,
        pubkey: standLaptopKey.publicKey,
      });
      const rD = randomHex(32);
      const commitD = computeCommitment(browserReq, rD);
      const pInit = await (await fetch(`${pStandBase}/v1/pair/init`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...browserReq, commit_d: commitD }),
      })).json();
      const pPop = signBytes(standLaptopKey.alg, standLaptopKey.privateKeyPem, buildPopMessage({ request_id: pInit.request_id, commit_d: commitD, r_d: rD, r_s: pInit.r_s }));
      await fetch(`${pStandBase}/v1/pair/reveal`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ request_id: pInit.request_id, r_d: rD, pop_sig: pPop }),
      });
      const sas = deriveComparisonCode(browserReq, rD, pInit.r_s);

      // Trusted phone lists pending: MUST NOT contain comparison_code (M1)
      const pendRes = await (await fetch(`${pStandBase}/v1/pair/pending`, {
        headers: { authorization: `Bearer ${verT.session_token}` },
      })).json();
      check("standalone portal: /v1/pair/pending shows pending laptop WITHOUT comparison_code",
        pendRes.pending.length === 1 &&
        pendRes.pending[0].device_name === "owner-laptop" &&
        pendRes.pending[0].comparison_code === undefined);

      // Trusted phone approves laptop with the 6-digit comparison code
      const appRes = await fetch(`${pStandBase}/v1/pair/approve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${verT.session_token}`,
        },
        body: JSON.stringify({ request_id: pInit.request_id, comparison_code: sas.code }),
      });
      const appJson = await appRes.json();
      check("standalone portal: trusted device approves new browser with 6-digit code", appRes.status === 200 && Boolean(appJson.device_id));

      const chL = await (await fetch(`${pStandBase}/v1/auth/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_id: appJson.device_id }),
      })).json();
      const sigL = signBytes(
        standLaptopKey.alg,
        standLaptopKey.privateKeyPem,
        buildAuthMessage({ app: "chillacks", device_id: appJson.device_id, challenge_id: chL.challenge_id, nonce: chL.nonce }),
      );
      const verLRes = await fetch(`${pStandBase}/v1/auth/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_id: appJson.device_id, challenge_id: chL.challenge_id, signature: sigL }),
      });
      const lCookie = (verLRes.headers.get("set-cookie") || "").split(";")[0];
      const rLConvs = await fetch(`${pStandBase}/conversations`, { headers: { cookie: lCookie } });
      check("standalone portal: approved browser cookie accesses /conversations (200)", rLConvs.status === 200);
    } finally {
      await portalStand.close();
    }
  }

  // =========================================================================
  // SECTION 4: Shared pairing module integrity / optional cross-repo parity
  // =========================================================================
  console.log("\n--- Section 4: shared pairing module parity check ---");
  {
    const coreFiles = ["crypto.mjs", "store.mjs", "protocol.mjs"];
    const allFiles = [...coreFiles, "seat-auth.mjs", "projection.mjs"];
    for (const f of allFiles) {
      const p = path.join(HERE, "pairing", f);
      check(`pairing/${f} exists and is non-empty`, fs.existsSync(p) && fs.statSync(p).size > 0);
    }
    const refDir = process.env.PAIRING_SYNC_REF || "";
    if (refDir && fs.existsSync(refDir)) {
      for (const f of allFiles) {
        const refPath = path.join(refDir, f);
        if (!fs.existsSync(refPath)) continue;
        const a = fs.readFileSync(path.join(HERE, "pairing", f));
        const b = fs.readFileSync(refPath);
        check(`pairing/${f} matches PAIRING_SYNC_REF byte-for-byte`, a.equals(b));
      }
    }
  }
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}

console.log(`\n${passCount} passed, ${failCount} failed`);
if (failCount > 0) process.exit(1);
console.log("ALL GREEN: T365 House Device Pairing Stage 2.");
