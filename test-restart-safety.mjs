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
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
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

  // =========================================================================
  // B) hub: removing the last legacy token in valid {} takes effect,
  //    while missing / empty / corrupt tokens.json keeps the previous set
  // =========================================================================
  console.log("\n--- B) hub last legacy token reload safety ---");
  {
    const dir = path.join(TMP, "secB");
    fs.mkdirSync(dir, { recursive: true });
    const kA = makeKey(dir, "alice");
    writeProjection(dir, ROSTER, [kA.record], 1);
    const tokFile = path.join(dir, "tokens.json");
    const legTok = "legacy-last-token-aaaaaaaaaaaaaaaaaaaa";
    fs.writeFileSync(tokFile, JSON.stringify({ leg: legTok }));
    const port = await freePort();
    const hub = await startHub({
      port,
      dir,
      rosterPubB64: ROSTER.publicKey,
      extraEnv: { CHILLACKS_TOKENS: tokFile },
    });

    const ac = new AbortController();
    const streamRes = await fetch(`${hub.url}/stream?agent=leg`, {
      headers: { "x-chillacks-token": legTok },
      signal: ac.signal,
    });
    let streamClosed = false;
    (async () => {
      const r = streamRes.body.getReader();
      try { while (!(await r.read()).done) {} } catch {}
      streamClosed = true;
    })();
    await new Promise((r) => setTimeout(r, 150));

    const sendLeg = async (txt) =>
      (await fetch(`${hub.url}/send`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-chillacks-token": legTok },
        body: JSON.stringify({ text: txt }),
      })).status;

    // B1: missing file -> keep previous token
    fs.unlinkSync(tokFile);
    await new Promise((r) => setTimeout(r, 400));
    check("B1: missing tokens.json keeps previous token", !streamClosed && (await sendLeg("after unlink")) === 200);

    // B2: 0-byte empty file -> keep previous token
    fs.writeFileSync(tokFile, "");
    await new Promise((r) => setTimeout(r, 400));
    check("B2: 0-byte tokens.json keeps previous token", !streamClosed && (await sendLeg("after 0-byte")) === 200);

    // B3: half-written / corrupt JSON -> keep previous token
    fs.writeFileSync(tokFile, '{"leg": "half-written');
    await new Promise((r) => setTimeout(r, 400));
    check("B3: corrupt tokens.json keeps previous token", !streamClosed && (await sendLeg("after corrupt")) === 200);

    // Mint a ws ticket right before removing the last token
    const tkRes = await (await fetch(`${hub.url}/ws-ticket`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-chillacks-token": legTok },
      body: "{}",
    })).json();
    check("B4 prep: minted ws-ticket for last legacy token", Boolean(tkRes.ticket));

    // B4: valid {} -> closes open stream, drops ws ticket, refuses /send (401), keeps identity enforced
    fs.writeFileSync(tokFile, "{}\n");
    const closed = await waitUntil(() => streamClosed, 2000);
    const stSend = await sendLeg("after empty obj");
    const stAnon = (await fetch(`${hub.url}/roster`)).status;
    // Try upgrading WS with the ticket minted before removal
    const wsStatus = await new Promise((resolve) => {
      const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
        const key = crypto.randomBytes(16).toString("base64");
        sock.write(
          `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
            `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n` +
            `Sec-WebSocket-Protocol: chillacks, chillacks.ticket.${tkRes.ticket}\r\n\r\n`,
        );
      });
      let buf = "";
      sock.on("data", (d) => {
        buf += d.toString("utf8");
        if (buf.includes("\r\n")) {
          const m = /^HTTP\/1\.1 (\d+)/.exec(buf);
          sock.destroy();
          resolve(m ? Number(m[1]) : 0);
        }
      });
      sock.on("error", () => resolve(0));
    });
    check("B4a: valid {} closes open legacy stream", closed);
    check("B4b: valid {} refuses /send with removed last token (401)", stSend === 401, `status=${stSend}`);
    check("B4c: valid {} drops unused ws-ticket for removed last token (401)", wsStatus === 401, `ws=${wsStatus}`);
    check("B4d: valid {} keeps identity enforced (anon /roster 401)", stAnon === 401, `anon=${stAnon}`);
    ac.abort();
    await stopHub(hub, "SIGKILL");

    // B5: legacy-only hub (no pairing) with valid {} also revokes last token without reopening the room
    const dir2 = path.join(TMP, "secB-legacy");
    fs.mkdirSync(dir2, { recursive: true });
    const tokFile2 = path.join(dir2, "tokens.json");
    fs.writeFileSync(tokFile2, JSON.stringify({ leg: legTok }));
    const port2 = await freePort();
    const hub2 = await startHub({ port: port2, dir: dir2, extraEnv: { CHILLACKS_TOKENS: tokFile2 } });
    fs.writeFileSync(tokFile2, "{}\n");
    await new Promise((r) => setTimeout(r, 450));
    const stSend2 = (await fetch(`${hub2.url}/send`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-chillacks-token": legTok },
      body: JSON.stringify({ text: "nope" }),
    })).status;
    const stAnon2 = (await fetch(`${hub2.url}/roster`)).status;
    check(
      "B5: legacy-only hub revokes last token on valid {} while keeping room closed",
      stSend2 === 401 && stAnon2 === 401,
      `send=${stSend2} anon=${stAnon2}`,
    );
    await stopHub(hub2, "SIGKILL");

    // B6: startup safety when identity is off (refuse exit 2 on tokens.json={}, LEGACY_TOKENS=0, or 0.0.0.0;
    // allow open loopback only with CHILLACKS_ALLOW_OPEN=1; pairing-on hub starts unchanged)
    const runHubStartup = async ({ dir: hDir, extraEnv = {} }) => {
      const pPort = await freePort();
      const baseEnv = { ...process.env };
      for (const k of Object.keys(baseEnv)) if (k.startsWith("CHILLACKS")) delete baseEnv[k];
      const proc = spawn(process.execPath, [path.join(HERE, "hub.mjs")], {
        cwd: HERE,
        env: {
          ...baseEnv,
          HOME: hDir,
          USERPROFILE: hDir,
          CHILLACKS_HOST: "127.0.0.1",
          CHILLACKS_PORT: String(pPort),
          CHILLACKS_ARCHIVE: hDir,
          ...extraEnv,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      proc.stdout.on("data", (d) => (out += d));
      proc.stderr.on("data", (d) => (out += d));
      const deadline = Date.now() + 3000;
      let started = false;
      let sendStatus = null;
      while (Date.now() < deadline) {
        if (proc.exitCode !== null) break;
        try {
          const r = await fetch(`http://127.0.0.1:${pPort}/send`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ from: "boss", to: "alice", text: "hi" }),
          });
          started = true;
          sendStatus = r.status;
          break;
        } catch {}
        await new Promise((r) => setTimeout(r, 60));
      }
      const exitCode = proc.exitCode;
      if (exitCode === null) {
        try { proc.kill("SIGKILL"); } catch {}
        await new Promise((r) => proc.once("exit", r));
      }
      return { exitCode, started, sendStatus, out };
    };

    const dirB6a = path.join(TMP, "secB6a-empty-tok");
    fs.mkdirSync(dirB6a, { recursive: true });
    fs.writeFileSync(path.join(dirB6a, "tokens.json"), "{}\n");
    const b6a = await runHubStartup({ dir: dirB6a });
    check("B6a: startup with tokens.json={} and no pairing refuses (exit 2)", b6a.exitCode === 2 && !b6a.started, `exit=${b6a.exitCode} started=${b6a.started} send=${b6a.sendStatus}`);

    const dirB6b = path.join(TMP, "secB6b-leg-off");
    fs.mkdirSync(dirB6b, { recursive: true });
    const b6b = await runHubStartup({ dir: dirB6b, extraEnv: { CHILLACKS_LEGACY_TOKENS: "0" } });
    check("B6b: startup with CHILLACKS_LEGACY_TOKENS=0 and no pairing refuses (exit 2)", b6b.exitCode === 2 && !b6b.started, `exit=${b6b.exitCode} started=${b6b.started} send=${b6b.sendStatus}`);

    const dirB6c = path.join(TMP, "secB6c-nonloop");
    fs.mkdirSync(dirB6c, { recursive: true });
    const b6c = await runHubStartup({ dir: dirB6c, extraEnv: { CHILLACKS_HOST: "0.0.0.0" } });
    check("B6c: startup on 0.0.0.0 with identity off refuses (exit 2)", b6c.exitCode === 2 && !b6c.started, `exit=${b6c.exitCode} started=${b6c.started}`);

    const b6d = await runHubStartup({ dir: dirB6a, extraEnv: { CHILLACKS_ALLOW_OPEN: "1" } });
    check("B6d: CHILLACKS_ALLOW_OPEN=1 on loopback intentionally allows open start", b6d.started && b6d.sendStatus === 200, `exit=${b6d.exitCode} started=${b6d.started} send=${b6d.sendStatus}`);

    const dirB6e = path.join(TMP, "secB6e-pairing-prod");
    fs.mkdirSync(dirB6e, { recursive: true });
    fs.writeFileSync(path.join(dirB6e, "tokens.json"), "{}\n");
    const kB6 = makeKey(dirB6e, "alice");
    writeProjection(dirB6e, ROSTER, [kB6.record], 1);
    const b6e = await runHubStartup({
      dir: dirB6e,
      extraEnv: { CHILLACKS_ROSTER_PUBKEY: ROSTER.publicKey, CHILLACKS_LEGACY_TOKENS: "0" },
    });
    check("B6e: projection-mode pairing start with tokens.json={} and LEGACY_TOKENS=0 starts closed (401)", b6e.started && b6e.sendStatus === 401, `exit=${b6e.exitCode} started=${b6e.started} send=${b6e.sendStatus}`);
  }

  // =========================================================================
  // C) hub + channel: DM and group DM name absent recipients (missed)
  // =========================================================================
  console.log("\n--- C) absent recipient names on DM and group DM ---");
  {
    const dir = path.join(TMP, "secC");
    fs.mkdirSync(dir, { recursive: true });
    const kA = makeKey(dir, "alice");
    const kB = makeKey(dir, "bob");
    const kC = makeKey(dir, "carol");
    writeProjection(dir, ROSTER, [kA.record, kB.record, kC.record], 1);
    const port = await freePort();
    const hub = await startHub({
      port,
      dir,
      rosterPubB64: ROSTER.publicKey,
      extraEnv: { CHILLACKS_LEGACY_TOKENS: "0" },
    });
    const aA = createChillacksClientAuth({ hub: hub.url, seat: "alice", keyFile: kA.keyFile, log: () => {} });
    const aC = createChillacksClientAuth({ hub: hub.url, seat: "carol", keyFile: kC.keyFile, log: () => {} });

    // Only carol is connected; bob is absent
    const acC = new AbortController();
    const resC = await aC.fetch(`${hub.url}/stream?agent=carol&client=test`, { signal: acC.signal });
    (async () => { const r = resC.body.getReader(); try { while (!(await r.read()).done) {} } catch {} })();
    await new Promise((r) => setTimeout(r, 120));

    const postA = async (body) =>
      (await aA.fetch("/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })).json();

    const dmAbsent = await postA({ to: "bob", text: "dm to absent bob" });
    check(
      "C1: plain DM to absent seat returns missed: ['bob']",
      dmAbsent.delivered_to === 0 && JSON.stringify(dmAbsent.missed) === JSON.stringify(["bob"]),
      JSON.stringify(dmAbsent),
    );

    const grpPartial = await postA({ to: "alice,bob,carol", text: "group with bob absent" });
    check(
      "C2: group DM returns delivered_to=1 and missed: ['bob']",
      grpPartial.delivered_to === 1 && JSON.stringify(grpPartial.missed) === JSON.stringify(["bob"]),
      JSON.stringify(grpPartial),
    );

    const dmPresent = await postA({ to: "carol", text: "dm to present carol" });
    check(
      "C3: plain DM to present seat omits missed",
      dmPresent.delivered_to === 1 && dmPresent.missed === undefined,
      JSON.stringify(dmPresent),
    );

    // C4: channel.mjs chillacks_send prints the absent seat names to the sender
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(HERE, "channel.mjs")],
      env: {
        ...process.env,
        CHILLACKS_AGENT: "alice",
        CHILLACKS_HUB: hub.url,
        CHILLACKS_KEY_FILE: kA.keyFile,
        CHILLACKS_SPEAK_ONLY: "1",
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "test-c", version: "0.1.0" });
    await client.connect(transport);
    const rDm = await client.callTool({ name: "chillacks_send", arguments: { to: "bob", text: "via mcp dm" } });
    const txtDm = rDm.content?.[0]?.text || "";
    check("C4a: channel.mjs chillacks_send names absent DM recipient", /not present:\s*bob\b/.test(txtDm), txtDm);

    const rGrp = await client.callTool({ name: "chillacks_send", arguments: { to: "alice,bob,carol", text: "via mcp group" } });
    const txtGrp = rGrp.content?.[0]?.text || "";
    check(
      "C4b: channel.mjs chillacks_send names absent group recipient alongside delivered count",
      txtGrp.includes("1 recipient(s)") && /not present:\s*bob\b/.test(txtGrp),
      txtGrp,
    );
    await client.close();
    acC.abort();
    await stopHub(hub, "SIGKILL");
  }

  // =========================================================================
  // D) hub: quiet window holds DMs for an away seat without counting delivered
  // =========================================================================
  console.log("\n--- D) quiet window holds for an away seat (not counted delivered) ---");
  {
    const dir = path.join(TMP, "secD");
    fs.mkdirSync(dir, { recursive: true });
    const kA = makeKey(dir, "alice");
    const kB = makeKey(dir, "bob");
    const kC = makeKey(dir, "carol");
    writeProjection(dir, ROSTER, [kA.record, kB.record, kC.record], 1);
    const port = await freePort();
    let hub = await startHub({
      port,
      dir,
      rosterPubB64: ROSTER.publicKey,
      extraEnv: { CHILLACKS_LEGACY_TOKENS: "0", CHILLACKS_HELD_MAX_S: "1" },
    });
    const aA = createChillacksClientAuth({ hub: hub.url, seat: "alice", keyFile: kA.keyFile, log: () => {} });
    const aB = createChillacksClientAuth({ hub: hub.url, seat: "bob", keyFile: kB.keyFile, log: () => {} });
    const aC = createChillacksClientAuth({ hub: hub.url, seat: "carol", keyFile: kC.keyFile, log: () => {} });

    const openInbox = async (auth, seat) => {
      const ac = new AbortController();
      const res = await auth.fetch(`${hub.url}/stream?agent=${seat}&client=test`, { signal: ac.signal });
      const msgs = [];
      (async () => {
        const r = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        try {
          for (;;) {
            const { value, done } = await r.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let i;
            while ((i = buf.indexOf("\n\n")) !== -1) {
              const frame = buf.slice(0, i);
              buf = buf.slice(i + 2);
              for (const line of frame.split("\n")) {
                if (line.startsWith("data: ")) msgs.push(JSON.parse(line.slice(6)));
              }
            }
          }
        } catch {}
      })();
      return { msgs, close: () => ac.abort() };
    };

    const post = async (auth, route, body) =>
      (await auth.fetch(route, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })).json();

    // Bob sets a 0.3 s quiet window and is NOT connected (away)
    await post(aB, "/quiet", { seconds: 0.3 });

    // D1: DM while Bob is away -> delivered_to=0, missed=['bob'], held_s=0.3; Bob gets it on return
    const d1 = await post(aA, "/send", { to: "bob", text: "held while bob away" });
    check(
      "D1a: DM to away quiet seat returns delivered_to=0, missed=['bob'], held_s=0.3",
      d1.delivered_to === 0 && JSON.stringify(d1.missed) === JSON.stringify(["bob"]) && d1.held_s === 0.3,
      JSON.stringify(d1),
    );
    const sB1 = await openInbox(aB, "bob");
    const gotD1 = await waitUntil(() => sB1.msgs.some((m) => m.id === d1.id), 2000);
    check("D1b: Bob receives the held DM once he reconnects within age limit", gotD1, JSON.stringify(sB1.msgs));
    sB1.close();
    await new Promise((r) => setTimeout(r, 150));

    // D2: Group DM with Carol present and Bob away-but-quiet -> delivered_to=1, missed=['bob'], held_by:{bob:0.3}
    const sC = await openInbox(aC, "carol");
    await new Promise((r) => setTimeout(r, 100));
    const d2 = await post(aA, "/send", { to: "alice,bob,carol", text: "group while bob away" });
    check(
      "D2a: group DM with away quiet Bob returns delivered_to=1, missed=['bob'], held_by:{bob:0.3}",
      d2.delivered_to === 1 && JSON.stringify(d2.missed) === JSON.stringify(["bob"]) && d2.held_by?.bob === 0.3,
      JSON.stringify(d2),
    );
    // Hub restarts while Bob is still away -> Bob reconnects -> gets d2 via recoverHeld
    await stopHub(hub, "SIGKILL");
    sC.close();
    hub = await startHub({
      port,
      dir,
      rosterPubB64: ROSTER.publicKey,
      extraEnv: { CHILLACKS_LEGACY_TOKENS: "0", CHILLACKS_HELD_MAX_S: "1" },
    });
    const sB2 = await openInbox(aB, "bob");
    const gotD2 = await waitUntil(() => sB2.msgs.some((m) => m.id === d2.id), 2000);
    check("D2b: away-held group DM survives hub restart and reaches Bob on reconnect", gotD2, JSON.stringify(sB2.msgs));
    sB2.close();
    await new Promise((r) => setTimeout(r, 150));

    // D3: Away, held, returns past HELD_MAX_S (simulating >30 min) -> dropped, sender already told away
    const d3 = await post(aA, "/send", { to: "bob", text: "stale while bob away" });
    check(
      "D3a: sender told away (delivered_to=0, missed=['bob']) and held_s=0.3 at send time",
      d3.delivered_to === 0 && JSON.stringify(d3.missed) === JSON.stringify(["bob"]) && d3.held_s === 0.3,
      JSON.stringify(d3),
    );
    await new Promise((r) => setTimeout(r, 1400)); // > HELD_MAX_S (1 s)
    const sB3 = await openInbox(aB, "bob");
    await new Promise((r) => setTimeout(r, 400));
    const wakesLines = fs.readFileSync(path.join(dir, "wakes.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const wasDropped = wakesLines.some((w) => w.to === "bob" && Array.isArray(w.dropped) && w.dropped.includes(d3.id));
    check(
      "D3b: returning after age limit drops the stale held DM and logs dropped",
      !sB3.msgs.some((m) => m.id === d3.id) && wasDropped,
      `msgs=${sB3.msgs.length} dropped=${wasDropped}`,
    );
    sB3.close();
    await new Promise((r) => setTimeout(r, 150));

    // D4: Stay away across multiple sends past HELD_MAX_S -> hold() prunes stale entries as new ones arrive
    const d4a = await post(aA, "/send", { to: "bob", text: "old held msg while bob stays away" });
    await new Promise((r) => setTimeout(r, 1200)); // > HELD_MAX_S (1 s)
    const d4b = await post(aA, "/send", { to: "bob", text: "fresh held msg triggers prune" });
    const wakesAfterD4 = fs
      .readFileSync(path.join(dir, "wakes.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const prunedBeforeReturn = wakesAfterD4.some(
      (w) => w.to === "bob" && Array.isArray(w.dropped) && w.dropped.includes(d4a.id),
    );
    check(
      "D4: hold() prunes held messages older than HELD_MAX_S while recipient remains away",
      prunedBeforeReturn && d4b.id > d4a.id,
      `prunedBeforeReturn=${prunedBeforeReturn} d4a=${d4a.id} d4b=${d4b.id}`,
    );
    await stopHub(hub, "SIGKILL");
  }

  // =========================================================================
  // E) atomic temp-file + retry rename for channels.json and quiet.json
  // =========================================================================
  console.log("\n--- E) atomic writes for channels.json and quiet.json ---");
  {
    const hubSrc = fs.readFileSync(path.join(HERE, "hub.mjs"), "utf8");
    check(
      "E1: hub.mjs no longer writes channels.json or quiet.json with bare writeFileSync",
      !/fs\.writeFileSync\(\s*CHANNELS_FILE\b/.test(hubSrc) && !/fs\.writeFileSync\(\s*QUIET_FILE\b/.test(hubSrc),
    );

    let mod = null;
    try { mod = await import("./atomic-write.mjs"); } catch {}
    check("E2 prep: atomic-write.mjs exports writeFileAtomic", typeof mod?.writeFileAtomic === "function");

    if (typeof mod?.writeFileAtomic === "function") {
      const eDir = path.join(TMP, "secE");
      fs.mkdirSync(eDir, { recursive: true });
      const target = path.join(eDir, "quiet.json");
      fs.writeFileSync(target, '{"initial":1}\n');

      // E2: transient Windows-style EPERM/EBUSY on first 3 renames -> retries and succeeds, 0 .tmp left
      let attempts = 0;
      const t0 = Date.now();
      mod.writeFileAtomic(target, '{"alice":60}\n', {
        renameSync(src, dst) {
          attempts++;
          if (attempts <= 3) {
            const err = new Error("busy");
            err.code = attempts === 2 ? "EBUSY" : "EPERM";
            throw err;
          }
          fs.renameSync(src, dst);
        },
      });
      const elapsed = Date.now() - t0;
      const leftAfterOk = fs.readdirSync(eDir).filter((f) => f.endsWith(".tmp"));
      check(
        "E2: transient EPERM/EBUSY retries (~100 ms budget), updates target, leaves 0 .tmp",
        attempts === 4 && fs.readFileSync(target, "utf8") === '{"alice":60}\n' && leftAfterOk.length === 0 && elapsed >= 50,
        `attempts=${attempts} elapsed=${elapsed}ms tmp=${leftAfterOk.length}`,
      );

      // E3: persistent EPERM -> throws, preserves previous target intact, leaves 0 .tmp
      let permErr = null;
      try {
        mod.writeFileAtomic(target, '{"corrupt":true}\n', {
          renameSync() {
            const err = new Error("locked");
            err.code = "EPERM";
            throw err;
          },
        });
      } catch (e) {
        permErr = e;
      }
      const leftAfterFail = fs.readdirSync(eDir).filter((f) => f.endsWith(".tmp"));
      check(
        "E3: persistent EPERM preserves previous target and leaves 0 .tmp",
        permErr?.code === "EPERM" && fs.readFileSync(target, "utf8") === '{"alice":60}\n' && leftAfterFail.length === 0,
        `err=${permErr?.code} tmp=${leftAfterFail.length}`,
      );

      // E3b: write failure (e.g. disk full / ENOSPC) -> preserves previous target and cleans up .tmp
      let writeErr = null;
      try {
        mod.writeFileAtomic(target, '{"partial":true}\n', {
          writeFileSync() {
            const err = new Error("no space left on device");
            err.code = "ENOSPC";
            throw err;
          },
        });
      } catch (e) {
        writeErr = e;
      }
      const leftAfterWriteFail = fs.readdirSync(eDir).filter((f) => f.endsWith(".tmp"));
      check(
        "E3b: write failure (ENOSPC) preserves previous target and leaves 0 .tmp",
        writeErr?.code === "ENOSPC" &&
          fs.readFileSync(target, "utf8") === '{"alice":60}\n' &&
          leftAfterWriteFail.length === 0,
        `err=${writeErr?.code} tmp=${leftAfterWriteFail.length}`,
      );

      // E4: live hub updates channels.json and quiet.json repeatedly -> valid JSON, 0 .tmp left
      const kA = makeKey(eDir, "alice");
      writeProjection(eDir, ROSTER, [kA.record], 1);
      const port = await freePort();
      const hub = await startHub({ port, dir: eDir, rosterPubB64: ROSTER.publicKey, extraEnv: { CHILLACKS_LEGACY_TOKENS: "0" } });
      const aA = createChillacksClientAuth({ hub: hub.url, seat: "alice", keyFile: kA.keyFile, log: () => {} });
      let badReads = 0;
      for (let i = 1; i <= 10; i++) {
        await aA.fetch("/channel", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "join", channel: `g${i}` }) });
        await aA.fetch("/quiet", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: i * 5 }) });
        try {
          JSON.parse(fs.readFileSync(path.join(eDir, "channels.json"), "utf8"));
          JSON.parse(fs.readFileSync(path.join(eDir, "quiet.json"), "utf8"));
        } catch {
          badReads++;
        }
      }
      const leftLive = fs.readdirSync(eDir).filter((f) => f.endsWith(".tmp"));
      check(
        "E4: live hub channels.json & quiet.json writes stay valid JSON with 0 .tmp files left",
        badReads === 0 && leftLive.length === 0,
        `badReads=${badReads} tmp=${leftLive.length}`,
      );
      await stopHub(hub, "SIGKILL");
    }
  }

  // =========================================================================
  // F) check-restart.mjs: read-only restart verification script
  // =========================================================================
  console.log("\n--- F) read-only restart check script ---");
  {
    let mod = null;
    try { mod = await import("./check-restart.mjs"); } catch {}
    check("F1 prep: check-restart.mjs exists and exports helpers", typeof mod?.diffRosters === "function" && typeof mod?.checkDeviceScopes === "function" && typeof mod?.auditWindowMessages === "function");

    if (typeof mod?.diffRosters === "function") {
      // F1: Roster diff catches missing seat, auth downgrade (key -> token), and stream count drop (2 -> 1)
      const before = {
        taken_at: "2026-12-27T12:00:00.000Z",
        members: ["alice", "bob", "carol", "dave"],
        seats: {
          alice: { auth: "key", streams: 1 },
          bob: { auth: "key", streams: 2 },
          carol: { auth: "key", streams: 1 },
          dave: { auth: "key", streams: 1 },
        },
        channels: { ops: ["alice", "bob"] },
      };
      const after = {
        members: ["alice", "bob", "carol"],
        seats: {
          alice: { auth: "key", streams: 1 },
          bob: { auth: "key", streams: 1 },
          carol: { auth: "token", streams: 1 },
        },
        channels: { ops: ["alice", "bob"] },
      };
      const rd = mod.diffRosters(before, after);
      check(
        "F1: diffRosters catches missing seat, auth change, and dropped stream count",
        JSON.stringify(rd.missing) === JSON.stringify(["dave"]) &&
          rd.auth_changed.some((x) => x.name === "carol" && x.before === "key" && x.after === "token") &&
          rd.streams_changed.some((x) => x.name === "bob" && x.before === 2 && x.after === 1),
        JSON.stringify(rd),
      );

      // F1b: Pre-upgrade hub snapshot without `streams` reports streams_unknown and claims no stream change
      const rdLegacy = mod.diffRosters(
        { members: ["alice", "bob"], seats: { alice: { auth: "key" }, bob: { auth: "key" } } },
        { members: ["alice", "bob"], seats: { alice: { auth: "key", streams: 2 }, bob: { auth: "key", streams: 1 } } },
      );
      check(
        "F1b: pre-upgrade snapshot without streams reports streams_unknown and claims no change",
        rdLegacy.streams_changed.length === 0 &&
          JSON.stringify(rdLegacy.streams_unknown) === JSON.stringify(["alice", "bob"]),
        JSON.stringify(rdLegacy),
      );

      // F2: devices.json scope check returns ONLY name + yes/no (zero pubkey/fingerprint/device_id leakage)
      const fDir = path.join(TMP, "secF");
      fs.mkdirSync(fDir, { recursive: true });
      const kA = makeKey(fDir, "alice", ["chat:read", "chat:send"]);
      const kRO = makeKey(fDir, "portal", ["chat:read"]);
      const devFile = writeProjection(fDir, ROSTER, [kA.record, kRO.record], 1);
      const sc = mod.checkDeviceScopes(devFile);
      const scJson = JSON.stringify(sc);
      check(
        "F2: checkDeviceScopes flags missing chat:send and leaks zero keys/fingerprints/device_ids",
        sc.rows.some((r) => r.name === "alice" && r.read === true && r.send === true) &&
          sc.rows.some((r) => r.name === "portal" && r.read === true && r.send === false) &&
          !scJson.includes(kA.deviceId) &&
          !scJson.includes(kA.record.pubkey) &&
          !scJson.includes(kA.record.fingerprint),
        scJson,
      );

      // F2b: devices.json with 0 active chillacks devices is not ok (never silently clean)
      const emptyDev = path.join(fDir, "empty-devices.json");
      fs.writeFileSync(emptyDev, JSON.stringify({ devices: [] }));
      const scEmpty = mod.checkDeviceScopes(emptyDev);
      check(
        "F2b: devices.json with 0 active devices reports ok=false",
        scEmpty.ok === false && Boolean(scEmpty.error),
        JSON.stringify(scEmpty),
      );

      // F3: Message audit around cut: distinguishes missed, held (not wake), uncertain (last 5s before cut), and torn wakes line
      const cutMs = Date.parse("2026-12-27T12:00:00.000Z");
      const isoAt = (deltaS) => new Date(cutMs + deltaS * 1000).toISOString();
      const roomFile = path.join(fDir, "room.jsonl");
      const wakesFile = path.join(fDir, "wakes.jsonl");
      fs.writeFileSync(
        roomFile,
        [
          JSON.stringify({ id: 10, from: "alice", to: "bob", text: "clean early dm", ts: isoAt(-20) }),
          JSON.stringify({ id: 11, from: "alice", to: "bob", text: "last-seconds dm before cut", ts: isoAt(-2) }),
          JSON.stringify({ id: 12, from: "alice", to: null, group: ["alice", "bob", "carol"], text: "group dm after cut", ts: isoAt(3) }),
          JSON.stringify({ id: 13, from: "alice", to: "dave", text: "held dm for dave", ts: isoAt(4) }),
          JSON.stringify({ id: 14, from: "alice", to: null, kind: "status", text: "ignored status", ts: isoAt(5) }),
          JSON.stringify({ id: 15, from: "alice", to: "bob", text: "outside 60s window", ts: isoAt(-120) }),
        ].join("\n") + "\n",
      );
      fs.writeFileSync(
        wakesFile,
        [
          JSON.stringify({ ts: isoAt(-20), to: "bob", ids: [10] }),
          JSON.stringify({ ts: isoAt(-2), to: "bob", ids: [11] }),
          JSON.stringify({ ts: isoAt(3), to: "carol", ids: [12] }),
          JSON.stringify({ ts: isoAt(4), to: "dave", held: [13] }),
          '{"ts":"2026-12-27T12:00:05.000Z","to":"bob","id', // torn last line!
        ].join("\n"),
      );
      const roomBeforeBytes = fs.readFileSync(roomFile);
      const wakesBeforeBytes = fs.readFileSync(wakesFile);
      const audit = mod.auditWindowMessages({
        roomFile,
        wakesFile,
        before,
        after,
        cutMs,
        windowS: 60,
        uncertainS: 5,
      });
      const byId = Object.fromEntries(audit.items.map((x) => [x.id, x]));
      check("F3a: clean early woken DM (#10) and out-of-window (#15) and status (#14) are not flagged", !byId[10] && !byId[14] && !byId[15], JSON.stringify(Object.keys(byId)));
      check("F3b: woken DM in last 5 s before cut (#11) is listed as uncertain", JSON.stringify(byId[11]?.uncertain) === JSON.stringify(["bob"]), JSON.stringify(byId[11]));
      check("F3c: group DM (#12) flags bob as missed (not carol)", JSON.stringify(byId[12]?.missed) === JSON.stringify(["bob"]), JSON.stringify(byId[12]));
      check("F3d: held-only DM (#13) is listed as held, not woken, despite torn last line in wakes.jsonl", JSON.stringify(byId[13]?.held) === JSON.stringify(["dave"]) && audit.tornWakes === 1, JSON.stringify(byId[13]));
      check(
        "F3e: audit is strictly read-only (room.jsonl and wakes.jsonl bytes unchanged)",
        Buffer.compare(roomBeforeBytes, fs.readFileSync(roomFile)) === 0 && Buffer.compare(wakesBeforeBytes, fs.readFileSync(wakesFile)) === 0,
      );

      // F3f: Default mode (no --cut) flags woken msgs up to recipient's own `since` as uncertain,
      // extends past 60 s for late returners, and clears msgs woken after recipient's `since`
      const tSnap = Date.parse("2026-12-27T12:00:00.000Z");
      const isoS = (s) => new Date(tSnap + s * 1000).toISOString();
      const f3fRoom = path.join(fDir, "room-nocut.jsonl");
      const f3fWakes = path.join(fDir, "wakes-nocut.jsonl");
      fs.writeFileSync(
        f3fRoom,
        [
          JSON.stringify({ id: 1, from: "alice", to: "bob", text: "woken 40s after snapshot before kill", ts: isoS(40) }),
          JSON.stringify({ id: 2, from: "alice", to: "bob", text: "missed 100s after snapshot while away", ts: isoS(100) }),
          JSON.stringify({ id: 3, from: "alice", to: "bob", text: "woken cleanly after bob reconnected", ts: isoS(150) }),
        ].join("\n") + "\n",
      );
      fs.writeFileSync(
        f3fWakes,
        [
          JSON.stringify({ ts: isoS(40), to: "bob", ids: [1] }),
          JSON.stringify({ ts: isoS(150), to: "bob", ids: [3] }),
        ].join("\n") + "\n",
      );
      const nocutAudit = mod.auditWindowMessages({
        roomFile: f3fRoom,
        wakesFile: f3fWakes,
        before: { taken_at: isoS(0), members: ["alice", "bob"], seats: { alice: { auth: "key" }, bob: { auth: "key" } } },
        after: { members: ["alice", "bob"], seats: { alice: { auth: "key", since: isoS(50) }, bob: { auth: "key", since: isoS(120) } } },
        nowMs: tSnap + 200 * 1000,
      });
      const ncById = Object.fromEntries(nocutAudit.items.map((x) => [x.id, x]));
      check(
        "F3f: no --cut flags pre-reconnect wake (#1) uncertain, late away DM (#2) missed, post-reconnect (#3) clean",
        nocutAudit.ok === true &&
          JSON.stringify(ncById[1]?.uncertain) === JSON.stringify(["bob"]) &&
          JSON.stringify(ncById[2]?.missed) === JSON.stringify(["bob"]) &&
          !ncById[3],
        JSON.stringify(nocutAudit.items),
      );

      // F3g: Snapshot at 0 s, stop at 40 s, hub back at 70 s, bob back at 110 s (msgs at -3, 38, 75, 100, 118)
      const f3gRoom = path.join(fDir, "room-timeline.jsonl");
      const f3gWakes = path.join(fDir, "wakes-timeline.jsonl");
      fs.writeFileSync(
        f3gRoom,
        [
          JSON.stringify({ id: 1, from: "alice", to: "bob", text: "m1 before snap", ts: isoS(-3) }),
          JSON.stringify({ id: 2, from: "alice", to: "bob", text: "m2 2s before stop", ts: isoS(38) }),
          JSON.stringify({ id: 3, from: "alice", to: "bob", text: "m3 while bob away", ts: isoS(75) }),
          JSON.stringify({ id: 4, from: "alice", to: "bob", text: "m4 still away", ts: isoS(100) }),
          JSON.stringify({ id: 5, from: "alice", to: "bob", text: "m5 after bob back", ts: isoS(118) }),
        ].join("\n") + "\n",
      );
      fs.writeFileSync(
        f3gWakes,
        [
          JSON.stringify({ ts: isoS(-3), to: "bob", ids: [1] }),
          JSON.stringify({ ts: isoS(38), to: "bob", ids: [2] }),
          JSON.stringify({ ts: isoS(118), to: "bob", ids: [5] }),
        ].join("\n") + "\n",
      );
      const tlAudit = mod.auditWindowMessages({
        roomFile: f3gRoom,
        wakesFile: f3gWakes,
        before: { taken_at: isoS(0), members: ["alice", "bob"], seats: { alice: { auth: "key" }, bob: { auth: "key" } } },
        after: { members: ["alice", "bob"], seats: { alice: { auth: "key", since: isoS(70) }, bob: { auth: "key", since: isoS(110) } } },
        nowMs: tSnap + 130 * 1000,
      });
      const tlById = Object.fromEntries(tlAudit.items.map((x) => [x.id, x]));
      check(
        "F3g: 0/40/70/110 timeline flags #1,#2 uncertain, #3,#4 missed, and leaves #5 clean",
        tlAudit.ok === true &&
          JSON.stringify(tlById[1]?.uncertain) === JSON.stringify(["bob"]) &&
          JSON.stringify(tlById[2]?.uncertain) === JSON.stringify(["bob"]) &&
          JSON.stringify(tlById[3]?.missed) === JSON.stringify(["bob"]) &&
          JSON.stringify(tlById[4]?.missed) === JSON.stringify(["bob"]) &&
          !tlById[5],
        JSON.stringify(tlAudit.items),
      );

      // F4: Live CLI end-to-end snapshot -> restart -> compare against real hub (verifies streams field in /roster too)
      const fLiveDir = path.join(TMP, "secF-live");
      fs.mkdirSync(fLiveDir, { recursive: true });
      const k1 = makeKey(fLiveDir, "alice", ["chat:read", "chat:send"]);
      const k2 = makeKey(fLiveDir, "bob", ["chat:read", "chat:send"]);
      const liveDev = writeProjection(fLiveDir, ROSTER, [k1.record, k2.record], 1);
      const port = await freePort();
      let hub = await startHub({ port, dir: fLiveDir, rosterPubB64: ROSTER.publicKey, extraEnv: { CHILLACKS_LEGACY_TOKENS: "0" } });
      const a1 = createChillacksClientAuth({ hub: hub.url, seat: "alice", keyFile: k1.keyFile, log: () => {} });
      const a2 = createChillacksClientAuth({ hub: hub.url, seat: "bob", keyFile: k2.keyFile, log: () => {} });
      const openS = async (auth, seat) => {
        const ac = new AbortController();
        const r = await auth.fetch(`${hub.url}/stream?agent=${seat}&client=test`, { signal: ac.signal });
        (async () => { const rd = r.body.getReader(); try { while (!(await rd.read()).done) {} } catch {} })();
        return () => ac.abort();
      };
      const c1 = await openS(a1, "alice");
      const c2a = await openS(a2, "bob");
      const c2b = await openS(a2, "bob"); // 2 streams for bob
      await new Promise((r) => setTimeout(r, 150));

      const rosterLive = await (await a1.fetch("/roster")).json();
      check("F4a: GET /roster reports seats.bob.streams === 2", rosterLive.seats?.bob?.streams === 2, JSON.stringify(rosterLive.seats?.bob));

      const snapPath = path.join(fLiveDir, "before-snap.json");
      const runCli = (args) =>
        new Promise((resolve) => {
          const p = spawn(process.execPath, [path.join(HERE, "check-restart.mjs"), ...args], {
            cwd: HERE,
            env: { ...process.env, CHILLACKS_AGENT: "alice", CHILLACKS_HUB: hub.url, CHILLACKS_KEY_FILE: k1.keyFile },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let out = "", err = "";
          p.stdout.on("data", (d) => (out += d));
          p.stderr.on("data", (d) => (err += d));
          p.on("close", (code) => resolve({ code, out, err }));
        });

      const snap = await runCli(["snapshot", "--out", snapPath, "--devices", liveDev]);
      check("F4b: CLI snapshot exits 0 and prints only names + yes/no", snap.code === 0 && snap.out.includes("alice") && !snap.out.includes(k1.deviceId) && !snap.out.includes(k1.record.pubkey), snap.out.trim());

      // Restart hub, reconnect alice only (bob stays missing), alice sends DM to bob
      await stopHub(hub, "SIGKILL");
      c1(); c2a(); c2b();
      hub = await startHub({ port, dir: fLiveDir, rosterPubB64: ROSTER.publicKey, extraEnv: { CHILLACKS_LEGACY_TOKENS: "0" } });
      const c1After = await openS(a1, "alice");
      await new Promise((r) => setTimeout(r, 150));
      await a1.fetch("/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to: "bob", text: "missed during restart" }) });
      await new Promise((r) => setTimeout(r, 100));

      const cmp = await runCli(["compare", "--before", snapPath, "--archive", fLiveDir, "--devices", liveDev]);
      check(
        "F4c: CLI compare exits 1, flags missing bob, missed DM, selftest note, and leaks zero key material",
        cmp.code === 1 &&
          /missing.*bob/i.test(cmp.out) &&
          /missed.*bob/i.test(cmp.out) &&
          /chillacks_selftest/.test(cmp.out) &&
          !cmp.out.includes(k1.deviceId) &&
          !cmp.out.includes(k1.record.pubkey),
        cmp.out.trim(),
      );

      // F4d: Missing room.jsonl or missing devices.json must never report clean (exit 1)
      const emptyArchive = path.join(TMP, "secF-empty-archive");
      fs.mkdirSync(emptyArchive, { recursive: true });
      const cmpNoArch = await runCli(["compare", "--before", snapPath, "--archive", emptyArchive, "--devices", liveDev]);
      const cmpNoDev = await runCli(["compare", "--before", snapPath, "--archive", fLiveDir, "--devices", path.join(fLiveDir, "missing-devices.json")]);
      check(
        "F4d: CLI compare exits 1 when archive room.jsonl or devices.json is missing",
        cmpNoArch.code === 1 && /NOT RUN/.test(cmpNoArch.out) && cmpNoDev.code === 1 && /devices check: ERROR/.test(cmpNoDev.out),
        `noArch=${cmpNoArch.code} noDev=${cmpNoDev.code}`,
      );
      const checkRestartSrc = fs.readFileSync(path.join(HERE, "check-restart.mjs"), "utf8");
      check(
        "F4e: check-restart.mjs uses process.exitCode (no hard process.exit after fetch)",
        !/process\.exit\s*\(/.test(checkRestartSrc) && /process\.exitCode\s*=/.test(checkRestartSrc),
      );
      c1After();
      await stopHub(hub, "SIGKILL");
    }
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
