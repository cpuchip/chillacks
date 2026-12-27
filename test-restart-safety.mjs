#!/usr/bin/env node
/**
 * test-restart-safety.mjs: resilience checks around hub restarts and live token reloads.
 * Uses throwaway localhost hubs and temporary archive directories.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { generateDeviceKeyPair, signProjectionEnvelope } from "./pairing/crypto.mjs";
import {
  createChillacksClientAuth,
  saveSeatMeta,
  SeatKeyRefusedError,
  SeatTransientAuthError,
} from "./pairing/seat-auth.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

let passed = 0;
let failed = 0;
function check(label, cond, detail = "") {
  if (cond) {
    passed++;
    console.log(`PASS  ${label}${detail ? ` (${detail})` : ""}`);
  } else {
    failed++;
    console.error(`FAIL  ${label}${detail ? ` (${detail})` : ""}`);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function makeKey(dir, name, scopes = ["chat:read", "chat:send"]) {
  const pair = generateDeviceKeyPair("ed25519");
  const keyFile = path.join(dir, "keys", `${name}.pem`);
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  fs.writeFileSync(keyFile, pair.privateKeyPem, { mode: 0o600 });
  const deviceId = `dev_${name}_${crypto.randomBytes(4).toString("hex")}`;
  saveSeatMeta(keyFile, {
    alg: pair.alg,
    pubkey: pair.publicKey,
    fingerprint: pair.fingerprint,
    seat_name: name,
    apps: { chillacks: { device_id: deviceId, enrolled_at: new Date().toISOString() } },
  });
  return {
    keyFile,
    deviceId,
    record: {
      device_id: deviceId,
      app: "chillacks",
      device_kind: "seat",
      device_name: name,
      alg: pair.alg,
      pubkey: pair.publicKey,
      fingerprint: pair.fingerprint,
      scopes,
      status: "active",
      approved_by: "test",
      approved_at: Date.now(),
      revoked_at: null,
      revoked_by: null,
    },
  };
}

function writeProjection(dir, rosterPair, devices, version = 1) {
  const now = Date.now();
  const env = signProjectionEnvelope(
    { v: 1, app: "chillacks", version, generated_at: now, expires_at: now + 300_000, devices },
    rosterPair.privateKeyPem,
  );
  const p = path.join(dir, "devices.json");
  fs.writeFileSync(p, JSON.stringify(env, null, 2));
  return p;
}

async function startHub({ port, dir, rosterPubB64 = "", extraEnv = {} }) {
  const logs = [];
  const env = {
    ...process.env,
    CHILLACKS_HOST: "127.0.0.1",
    CHILLACKS_PORT: String(port),
    CHILLACKS_ARCHIVE: dir,
    CHILLACKS_PING_MS: "2000",
    ...extraEnv,
  };
  delete env.CHILLACKS_TOKEN;
  delete env.CHILLACKS_TOKEN_FILE;
  delete env.CHILLACKS_KEY_FILE;
  if (rosterPubB64) env.CHILLACKS_ROSTER_PUBKEY = rosterPubB64;
  else {
    delete env.CHILLACKS_ROSTER_PUBKEY;
    delete env.CHILLACKS_ROSTER_PUBKEY_FILE;
  }
  const child = spawn(process.execPath, [path.join(HERE, "hub.mjs")], {
    cwd: HERE,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => logs.push(d.toString("utf8")));
  child.stdout.on("data", (d) => logs.push(d.toString("utf8")));
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${url}/roster`);
      if (r.status === 401 || r.status === 200) return { child, url, logs };
    } catch {}
    await new Promise((r) => setTimeout(r, 40));
  }
  child.kill("SIGKILL");
  throw new Error(`hub failed to start: ${logs.join("")}`);
}

async function stopHub(h, sig = "SIGKILL") {
  if (!h?.child || h.child.exitCode !== null) return;
  await new Promise((resolve) => {
    h.child.once("exit", resolve);
    h.child.kill(sig);
  });
}

async function waitUntil(pred, timeoutMs = 6000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "chillacks-restart-safety-"));
const ROSTER = generateDeviceKeyPair("ed25519");

try {
  // =========================================================================
  // A) seat-auth: only listed refusal codes are permanent key refusals
  // =========================================================================
  console.log("\n--- A) seat-auth transient vs permanent auth failures ---");
  {
    const dir = path.join(TMP, "secA");
    fs.mkdirSync(dir, { recursive: true });
    const kA = makeKey(dir, "alice");
    const kB = makeKey(dir, "bob");
    writeProjection(dir, ROSTER, [kA.record, kB.record], 1);

    // A1: Challenge straddling hub restart (401 invalid_or_replayed_challenge) -> transient, 0 alarms, retries
    const port1 = await freePort();
    let hub = await startHub({
      port: port1,
      dir,
      rosterPubB64: ROSTER.publicKey,
      extraEnv: { CHILLACKS_LEGACY_TOKENS: "0" },
    });
    let restarted = false;
    const alarms1 = [];
    const customFetch = async (u, init) => {
      const res = await fetch(u, init);
      if (!restarted && String(u).endsWith("/v1/auth/challenge") && res.ok) {
        restarted = true;
        await stopHub(hub, "SIGKILL");
        hub = await startHub({
          port: port1,
          dir,
          rosterPubB64: ROSTER.publicKey,
          extraEnv: { CHILLACKS_LEGACY_TOKENS: "0" },
        });
      }
      return res;
    };
    const auth1 = createChillacksClientAuth({
      hub: hub.url,
      seat: "alice",
      keyFile: kA.keyFile,
      fetch: customFetch,
      onKeyRefused: (info) => alarms1.push(info),
      log: () => {},
    });
    let err1 = null;
    try {
      await auth1.getHeaders();
    } catch (e) {
      err1 = e;
    }
    check(
      "A1: challenge/verify across restart throws SeatTransientAuthError, not SeatKeyRefusedError",
      err1 instanceof SeatTransientAuthError && err1.code === "invalid_or_replayed_challenge" && alarms1.length === 0,
      `err=${err1?.name}:${err1?.code} alarms=${alarms1.length}`,
    );
    const retryHdrs = await auth1.getHeaders();
    check("A1: next attempt immediately signs in with a fresh challenge", Boolean(retryHdrs.authorization));
    await stopHub(hub, "SIGKILL");

    // A2: 401 challenge_expired and 404 without a refusal code -> transient, 0 alarms;
    //     403 device_revoked -> still SeatKeyRefusedError with 1 alarm.
    let mode = "expired";
    let challengeHits = 0;
    const mockPort = await freePort();
    const mockSrv = http.createServer(async (req, res) => {
      for await (const _ of req) {}
      const send = (code, obj) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.url === "/v1/auth/challenge") {
        challengeHits++;
        if (mode === "not_found") return send(404, { error: "not found" });
        if (mode === "revoked") return send(403, { error: "device_revoked", message: "revoked" });
        return send(200, { challenge_id: "ch_1", nonce: "a".repeat(64), app: "chillacks" });
      }
      if (req.url === "/v1/auth/verify") {
        if (mode === "expired") return send(401, { error: "challenge_expired", message: "expired" });
      }
      send(404, { error: "not found" });
    });
    await new Promise((r) => mockSrv.listen(mockPort, "127.0.0.1", r));

    const alarms2 = [];
    const auth2 = createChillacksClientAuth({
      hub: `http://127.0.0.1:${mockPort}`,
      seat: "alice",
      keyFile: kA.keyFile,
      onKeyRefused: (info) => alarms2.push(info),
      log: () => {},
    });
    let errExp = null;
    try { await auth2.getHeaders(); } catch (e) { errExp = e; }
    check(
      "A2a: 401 challenge_expired is transient with 0 alarms",
      errExp instanceof SeatTransientAuthError && errExp.code === "challenge_expired" && alarms2.length === 0,
      `${errExp?.name}:${errExp?.code} alarms=${alarms2.length}`,
    );

    mode = "not_found";
    let err404 = null;
    try { await auth2.getHeaders(); } catch (e) { err404 = e; }
    check(
      "A2b: 404 without refusal code (hub without pairing) is transient with 0 alarms",
      err404 instanceof SeatTransientAuthError && alarms2.length === 0,
      `${err404?.name}:${err404?.code} alarms=${alarms2.length}`,
    );

    mode = "revoked";
    let errRev = null;
    try { await auth2.getHeaders(); } catch (e) { errRev = e; }
    check(
      "A2c: 403 device_revoked still throws SeatKeyRefusedError and fires 1 alarm",
      errRev instanceof SeatKeyRefusedError && errRev.code === "device_revoked" && alarms2.length === 1,
      `${errRev?.name}:${errRev?.code} alarms=${alarms2.length}`,
    );
    mockSrv.close();

    // A3: Real watch.mjs survives 404 (hub up without pairing) using backoff (no tight loop),
    //     then connects and receives a message once the hub comes up with pairing;
    //     and STILL exits 5 on real device_revoked.
    const port3 = await freePort();
    let hub3 = await startHub({ port: port3, dir: path.join(TMP, "secA3-open") }); // pairing OFF -> /v1/auth/challenge returns 404
    const watchDir = path.join(TMP, "secA3-watch");
    fs.mkdirSync(watchDir, { recursive: true });
    const wOut = [];
    const wErr = [];
    const wp = spawn(process.execPath, [path.join(HERE, "watch.mjs"), "--deliver", "stdout"], {
      cwd: HERE,
      env: {
        ...process.env,
        CHILLACKS_AGENT: "alice",
        CHILLACKS_HUB: `http://127.0.0.1:${port3}`,
        CHILLACKS_KEY_FILE: kA.keyFile,
        CHILLACKS_ARCHIVE: watchDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    wp.stdout.on("data", (d) => wOut.push(d.toString("utf8")));
    wp.stderr.on("data", (d) => wErr.push(d.toString("utf8")));

    await new Promise((r) => setTimeout(r, 1400));
    const retryLines = wErr.join("").split("\n").filter((l) => l.includes("retry in"));
    check(
      "A3a: watch.mjs stays alive on 404 and backs off (not a tight loop)",
      wp.exitCode === null && retryLines.length >= 1 && retryLines.length <= 4,
      `exit=${wp.exitCode} retries=${retryLines.length}`,
    );

    // Now replace with a healthy pairing-enabled hub on the same port
    await stopHub(hub3, "SIGKILL");
    hub3 = await startHub({
      port: port3,
      dir,
      rosterPubB64: ROSTER.publicKey,
      extraEnv: { CHILLACKS_LEGACY_TOKENS: "0" },
    });
    const joined = await waitUntil(() => wErr.join("").includes("joined the room"), 6000);
    check("A3b: watch.mjs recovers and joins once pairing hub is healthy", joined, wErr.join("").trim().split("\n").slice(-2).join(" | "));
    const authB = createChillacksClientAuth({ hub: hub3.url, seat: "bob", keyFile: kB.keyFile, log: () => {} });
    await authB.fetch("/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: "alice", text: "hello after 404 recovery" }),
    });
    const heard = await waitUntil(() => wOut.join("").includes("hello after 404 recovery"), 3000);
    check("A3c: recovered watch.mjs receives live DM", heard, wOut.join("").trim());

    // Now revoke alice in devices.json v2 -> watch.mjs must exit 5 on real refusal
    writeProjection(dir, ROSTER, [{ ...kA.record, status: "revoked" }, kB.record], 2);
    const exited5 = await waitUntil(() => wp.exitCode === 5, 6000);
    check("A3d: watch.mjs still stops (exit 5) on device_revoked", exited5, `exit=${wp.exitCode}`);
    if (wp.exitCode === null) wp.kill("SIGKILL");
    await stopHub(hub3, "SIGKILL");
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
