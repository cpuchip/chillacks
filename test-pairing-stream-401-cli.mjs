#!/usr/bin/env node
/**
 * test-pairing-stream-401-cli.mjs: Tests the two follow-ups from #24493:
 * 1. Stream 401 drops the cached session and retries ONCE immediately (before normal
 *    backoff) across watch.mjs, channel.mjs, portal.mjs, agy-bridge.mjs, codex-bridge.mjs,
 *    orb-bridge.mjs, and stewards-bridge.mjs; a second 401 returns cleanly to normal backoff.
 * 2. pairing/seat-auth.mjs keygen prints public_key alongside fingerprint (no private key),
 *    and verify accepts --device <id> so a new key can be checked before <key>.pem.json exists.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  PROTOCOL_VERSION,
  generateDeviceKeyPair,
  signProjectionEnvelope,
} from "./pairing/crypto.mjs";
import { PairingEngine } from "./pairing/protocol.mjs";
import { createChillacksClientAuth } from "./pairing/seat-auth.mjs";
import { PairingStore } from "./pairing/store.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SEAT_AUTH_BIN = path.join(HERE, "pairing", "seat-auth.mjs");
const WATCH_BIN = path.join(HERE, "watch.mjs");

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

async function waitUntil(pred, timeoutMs = 5000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "chillacks-401-cli-"));

try {
  // =========================================================================
  // 1) seat-auth.mjs keygen prints public_key; verify --device <id> works without .pem.json
  // =========================================================================
  console.log("\n--- 1) seat-auth.mjs CLI keygen public_key & verify --device <id> ---");
  {
    const keyPath = path.join(TMP, "keys", "remote-seat.pem");
    const kg = spawnSync(process.execPath, [SEAT_AUTH_BIN, "keygen", "--seat", "remote-seat", "--key", keyPath], {
      encoding: "utf8",
      windowsHide: true,
    });
    check("seat-auth keygen exits 0", kg.status === 0, kg.stderr.trim());
    const kgJson = JSON.parse(kg.stdout || "{}");
    check(
      "seat-auth keygen prints public_key and fingerprint without leaking private key",
      typeof kgJson.public_key === "string" &&
        kgJson.public_key.length > 20 &&
        typeof kgJson.fingerprint === "string" &&
        !kg.stdout.includes("PRIVATE KEY"),
      `public_key=${Boolean(kgJson.public_key)} fp=${kgJson.fingerprint}`,
    );

    // Ensure NO .pem.json sidecar exists before verify!
    const metaPath = `${keyPath}.json`;
    if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
    check("sidecar .pem.json does not exist prior to verify --device", !fs.existsSync(metaPath));

    // Spin up a minimal pairing hub with remote-seat enrolled as dev_remote_999
    const rosterKey = generateDeviceKeyPair("ed25519");
    const store = new PairingStore();
    const now = Date.now();
    const env = signProjectionEnvelope(
      {
        v: PROTOCOL_VERSION,
        app: "chillacks",
        version: 1,
        generated_at: now,
        expires_at: now + 300_000,
        devices: [
          {
            device_id: "dev_remote_999",
            app: "chillacks",
            device_kind: "seat",
            device_name: "remote-seat",
            scopes: ["chat:read", "chat:send"],
            alg: "ed25519",
            pubkey: kgJson.public_key || generateDeviceKeyPair("ed25519").publicKey,
            fingerprint: kgJson.fingerprint || "0000:0000:0000:0000",
            status: "active",
            approved_by: "local-voucher",
            approved_at: now,
          },
        ],
      },
      rosterKey.privateKeyPem,
    );
    store.loadSignedProjection(env, rosterKey.publicKey, { expectedApp: "chillacks", now });
    const engine = new PairingEngine({ store, app: "chillacks", requireProjection: true });

    const miniHub = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      const send = (code, obj) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      try {
        if (req.method === "POST" && req.url === "/v1/auth/challenge") {
          return send(200, engine.createAuthChallenge(body));
        }
        if (req.method === "POST" && req.url === "/v1/auth/verify") {
          return send(200, engine.verifyAuthChallenge(body));
        }
        if (req.method === "GET" && req.url === "/v1/whoami") {
          const tok = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
          return send(200, engine.authenticateSession(tok));
        }
        send(404, { error: "not_found" });
      } catch (e) {
        send(e.status || 400, { error: e.code || "err", message: e.message });
      }
    });
    await new Promise((r) => miniHub.listen(0, "127.0.0.1", r));
    const port = miniHub.address().port;
    try {
      const ver = await new Promise((resolve) => {
        const p = spawn(
          process.execPath,
          [
            SEAT_AUTH_BIN, "verify",
            "--seat", "remote-seat",
            "--hub", `http://127.0.0.1:${port}`,
            "--key", keyPath,
            "--device", "dev_remote_999",
          ],
          { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        p.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
        p.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
        p.on("close", (status) => resolve({ status, stdout, stderr }));
      });
      const verJson = (() => { try { return JSON.parse(ver.stdout || "{}"); } catch { return {}; } })();
      check(
        "seat-auth verify --device <id> succeeds before .pem.json exists",
        ver.status === 0 && verJson.ok === true && verJson.device_id === "dev_remote_999" && verJson.whoami?.device_name === "remote-seat",
        `status=${ver.status} err=${ver.stderr.trim()}`,
      );
    } finally {
      miniHub.closeAllConnections?.();
      await new Promise((r) => miniHub.close(r));
    }
  }

  // =========================================================================
  // 2) Stream 401 drops cached session and retries ONCE immediately before backoff
  // =========================================================================
  console.log("\n--- 2) Stream 401 immediate one-shot retry across bridges ---");
  {
    const keyPath = path.join(TMP, "keys", "fast-retry.pem");
    const kp = generateDeviceKeyPair("ed25519");
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    fs.writeFileSync(keyPath, kp.privateKeyPem, { mode: 0o600 });
    fs.writeFileSync(
      `${keyPath}.json`,
      JSON.stringify({ v: 1, alg: kp.alg, pubkey: kp.publicKey, fingerprint: kp.fingerprint, seat_name: "fast-retry", apps: { chillacks: { device_id: "dev_fast" } } }),
    );

    const rosterKey = generateDeviceKeyPair("ed25519");
    const store = new PairingStore();
    const now = Date.now();
    store.loadSignedProjection(
      signProjectionEnvelope(
        {
          v: PROTOCOL_VERSION,
          app: "chillacks",
          version: 1,
          generated_at: now,
          expires_at: now + 300_000,
          devices: [
            {
              device_id: "dev_fast",
              app: "chillacks",
              device_kind: "seat",
              device_name: "fast-retry",
              scopes: ["chat:read", "chat:send"],
              alg: kp.alg,
              pubkey: kp.publicKey,
              fingerprint: kp.fingerprint,
              status: "active",
              approved_by: "local-voucher",
              approved_at: now,
            },
          ],
        },
        rosterKey.privateKeyPem,
      ),
      rosterKey.publicKey,
      { expectedApp: "chillacks", now },
    );
    const engine = new PairingEngine({ store, app: "chillacks", requireProjection: true });

    let streamCalls = 0;
    let t401 = 0;
    let tRetry200 = 0;
    let openRes = null;

    const srv = http.createServer(async (req, res) => {
      const send = (code, obj) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.method === "POST" && (req.url === "/v1/auth/challenge" || req.url === "/v1/auth/verify")) {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        try {
          if (req.url === "/v1/auth/challenge") return send(200, engine.createAuthChallenge(body));
          return send(200, engine.verifyAuthChallenge(body));
        } catch (e) {
          return send(e.status || 400, { error: e.code || "err", message: e.message });
        }
      }
      if (req.method === "GET" && req.url.startsWith("/stream")) {
        streamCalls += 1;
        const tok = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
        try {
          engine.authenticateSession(tok);
        } catch {
          if (!t401) t401 = Date.now();
          return send(401, { error: "invalid_session" });
        }
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(": connected\n\n");
        if (streamCalls === 1) {
          // Simulate revoke + restore: purge the first session and drop the stream!
          setTimeout(() => {
            store.purgeSessionsForDevice("dev_fast");
            res.end();
          }, 120);
        } else {
          tRetry200 = Date.now();
          openRes = res;
        }
        return;
      }
      send(404, { error: "not_found" });
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;

    const watchProc = spawn(process.execPath, [WATCH_BIN, "--deliver", "stdout"], {
      cwd: HERE,
      env: {
        ...process.env,
        CHILLACKS_AGENT: "fast-retry",
        CHILLACKS_HUB: `http://127.0.0.1:${port}`,
        CHILLACKS_ARCHIVE: path.join(TMP, "watch-dir"),
        CHILLACKS_KEY_FILE: keyPath,
        CHILLACKS_TOKEN: "",
        CHILLACKS_TOKEN_FILE: "",
        CHILLACKS_TOKENS: path.join(TMP, "no-tokens.json"),
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let watchLogs = "";
    watchProc.stderr.on("data", (d) => { watchLogs += d.toString("utf8"); });

    try {
      const reconnected = await waitUntil(() => tRetry200 > 0, 5000);
      const deltaMs = tRetry200 && t401 ? tRetry200 - t401 : Infinity;
      check(
        "watch.mjs retries 401 on /stream immediately with a fresh session (no backoff wait)",
        reconnected && deltaMs < 400 && !watchLogs.includes("stream 401"),
        `reconnected=${reconnected} deltaMs=${deltaMs} streamCalls=${streamCalls}`,
      );
    } finally {
      if (openRes) try { openRes.end(); } catch {}
      if (watchProc.exitCode === null) {
        watchProc.kill();
        await new Promise((r) => watchProc.once("exit", r));
      }
      srv.closeAllConnections?.();
      await new Promise((r) => srv.close(r));
    }

    // 2b) Double 401 stops after ONE immediate retry (never loops!)
    let always401Calls = 0;
    const srv401 = http.createServer(async (req, res) => {
      const send = (code, obj) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.method === "POST" && (req.url === "/v1/auth/challenge" || req.url === "/v1/auth/verify")) {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        if (req.url === "/v1/auth/challenge") return send(200, engine.createAuthChallenge(body));
        return send(200, engine.verifyAuthChallenge(body));
      }
      if (req.method === "GET" && req.url.startsWith("/stream")) {
        always401Calls += 1;
        return send(401, { error: "still_unauthorized" });
      }
      send(404, { error: "not_found" });
    });
    await new Promise((r) => srv401.listen(0, "127.0.0.1", r));
    const port401 = srv401.address().port;
    try {
      const auth = createChillacksClientAuth({
        hub: `http://127.0.0.1:${port401}`,
        seat: "fast-retry",
        keyFile: keyPath,
        log: () => {},
      });
      const r = await auth.fetch("/stream?agent=fast-retry", { redirect: "error" });
      try { await r.body?.cancel?.(); } catch {}
      check("auth.fetch retries 401 exactly ONCE (2 total /stream calls) and returns second 401 for normal backoff",
        r.status === 401 && always401Calls === 2, `status=${r.status} calls=${always401Calls}`);
    } finally {
      srv401.closeAllConnections?.();
      await new Promise((r) => srv401.close(r));
    }

    // 2c) Static verification that every bridge/listener opens /stream through auth.fetch / hubAuth.fetch
    const bridgeFiles = [
      "agy-bridge.mjs",
      "channel.mjs",
      "codex-bridge.mjs",
      "orb-bridge.mjs",
      "portal.mjs",
      "stewards-bridge.mjs",
      "watch.mjs",
    ];
    for (const bf of bridgeFiles) {
      const src = fs.readFileSync(path.join(HERE, bf), "utf8");
      const usesAuthFetch = /(?:auth|hubAuth)\.fetch\(\s*`\$\{(?:HUB|hub)\}\/stream\?/.test(src);
      check(`${bf} opens /stream via auth.fetch (gets immediate one-shot 401 retry)`, usesAuthFetch);
    }
  }

  // =========================================================================
  // 3) Stream backoff resets ONLY after staying up CHILLACKS_STREAM_STABLE_MS (default 30s)
  // =========================================================================
  console.log("\n--- 3) Stream backoff reset gated on 30s stability (CHILLACKS_STREAM_STABLE_MS) ---");
  {
    // 3a) Two listeners with the same seat name against an evicting hub: each join evicts the other,
    // so without a 30s stability threshold they swap places every 1s forever instead of backing off.
    const activeBySeat = new Map();
    let duelJoinCount = 0;
    const duelSrv = http.createServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && u.pathname === "/stream") {
        const seat = u.searchParams.get("agent") || "unnamed";
        const prev = activeBySeat.get(seat);
        if (prev) {
          try { prev.end(); } catch {}
        }
        duelJoinCount += 1;
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(": connected\n\n");
        activeBySeat.set(seat, res);
        req.on("close", () => {
          if (activeBySeat.get(seat) === res) activeBySeat.delete(seat);
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => duelSrv.listen(0, "127.0.0.1", r));
    const hubUrl = `http://127.0.0.1:${duelSrv.address().port}`;

    const spawnDuelListener = (tag) => {
      const p = spawn(process.execPath, [WATCH_BIN, "--deliver", "stdout"], {
        cwd: HERE,
        env: {
          ...process.env,
          CHILLACKS_AGENT: "duel-seat",
          CHILLACKS_HUB: hubUrl,
          CHILLACKS_ARCHIVE: path.join(TMP, `duel-${tag}`),
          CHILLACKS_TOKEN: "duel-secret-tok",
          CHILLACKS_TOKEN_FILE: "",
          CHILLACKS_TOKENS: path.join(TMP, "no-tokens.json"),
          CHILLACKS_KEY_FILE: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let logs = "";
      p.stderr.on("data", (d) => { logs += d.toString("utf8"); });
      return { proc: p, getLogs: () => logs };
    };

    const l1 = spawnDuelListener("a");
    await waitUntil(() => duelJoinCount >= 1, 3000);
    const l2 = spawnDuelListener("b");
    try {
      await new Promise((r) => setTimeout(r, 6500));
      const allLogs = l1.getLogs() + "\n" + l2.getLogs();
      const saw2s = allLogs.includes("retry in 2000 ms");
      const saw4s = allLogs.includes("retry in 4000 ms");
      check(
        "two listeners with one seat name back off instead of swapping every 1s",
        duelJoinCount <= 6 && saw2s && saw4s,
        `joins=${duelJoinCount} saw2s=${saw2s} saw4s=${saw4s}`,
      );
    } finally {
      for (const res of activeBySeat.values()) try { res.end(); } catch {}
      for (const p of [l1.proc, l2.proc]) {
        if (p.exitCode === null) {
          p.kill();
          await new Promise((r) => p.once("exit", r));
        }
      }
      duelSrv.closeAllConnections?.();
      await new Promise((r) => duelSrv.close(r));
    }

    // 3b) Shortened CHILLACKS_STREAM_STABLE_MS=200: short drops back off (1s->2s), stable >=200ms resets back to 1s
    let callIdx = 0;
    const srvStable = http.createServer((req, res) => {
      if (req.method === "GET" && req.url.startsWith("/stream")) {
        callIdx += 1;
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(": connected\n\n");
        const holdMs = callIdx <= 2 ? 30 : callIdx === 3 ? 320 : 5000;
        setTimeout(() => { try { res.end(); } catch {} }, holdMs);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => srvStable.listen(0, "127.0.0.1", r));
    const stablePort = srvStable.address().port;
    const stableProc = spawn(process.execPath, [WATCH_BIN, "--deliver", "stdout"], {
      cwd: HERE,
      env: {
        ...process.env,
        CHILLACKS_AGENT: "stable-seat",
        CHILLACKS_HUB: `http://127.0.0.1:${stablePort}`,
        CHILLACKS_ARCHIVE: path.join(TMP, "stable-watch"),
        CHILLACKS_TOKEN: "tok",
        CHILLACKS_TOKEN_FILE: "",
        CHILLACKS_TOKENS: path.join(TMP, "no-tokens.json"),
        CHILLACKS_KEY_FILE: "",
        CHILLACKS_STREAM_STABLE_MS: "200",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stableLogs = "";
    stableProc.stderr.on("data", (d) => { stableLogs += d.toString("utf8"); });
    try {
      await waitUntil(() => callIdx >= 4, 6500);
      const retries = [...stableLogs.matchAll(/retry in (\d+) ms/g)].map((m) => Number(m[1]));
      // Call 1 (30ms < 200ms) -> retry in 1000 ms (delay -> 2000)
      // Call 2 (30ms < 200ms) -> retry in 2000 ms (delay -> 4000)
      // Call 3 (320ms >= 200ms) -> resets delay to 1000 -> retry in 1000 ms
      check(
        "backoff grows on short drops (1000->2000) and resets to 1000 after staying up >= CHILLACKS_STREAM_STABLE_MS",
        retries.length >= 3 && retries[0] === 1000 && retries[1] === 2000 && retries[2] === 1000,
        `retries=[${retries.join(",")}] calls=${callIdx}`,
      );
    } finally {
      if (stableProc.exitCode === null) {
        stableProc.kill();
        await new Promise((r) => stableProc.once("exit", r));
      }
      srvStable.closeAllConnections?.();
      await new Promise((r) => srvStable.close(r));
    }

    // 3c) Static check: all 7 listeners gate backoff reset on CHILLACKS_STREAM_STABLE_MS
    const bridgeFiles = [
      "agy-bridge.mjs",
      "channel.mjs",
      "codex-bridge.mjs",
      "orb-bridge.mjs",
      "portal.mjs",
      "stewards-bridge.mjs",
      "watch.mjs",
    ];
    for (const bf of bridgeFiles) {
      const src = fs.readFileSync(path.join(HERE, bf), "utf8");
      const gatesReset = src.includes("CHILLACKS_STREAM_STABLE_MS");
      check(`${bf} gates reconnect delay reset on CHILLACKS_STREAM_STABLE_MS`, gatesReset);
    }
  }
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}

console.log(`\n${passCount} passed, ${failCount} failed`);
if (failCount > 0) {
  process.exitCode = 1;
} else {
  console.log("ALL GREEN: stream 401 one-shot retry and seat-auth CLI improvements.");
}
