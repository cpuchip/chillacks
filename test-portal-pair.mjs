import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createPortalServer } from "./portal.mjs";
import {
  PROTOCOL_VERSION,
  buildAuthMessage,
  generateDeviceKeyPair,
  signMessage,
  signProjectionEnvelope,
} from "./pairing/crypto.mjs";

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "chillacks-pair-"));
}

async function signInPortal(baseUrl, auth) {
  const code = auth.signinCode("owner", { label: "test-browser", now: Date.now() });
  const r = await fetch(`${baseUrl}/signin`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: baseUrl,
    },
    body: `code=${encodeURIComponent(code)}`,
    redirect: "manual",
  });
  assert.equal(r.status, 303);
  const cookie = r.headers.get("set-cookie").split(";")[0];
  assert.ok(cookie.includes("="));
  return cookie;
}

describe("portal /pair device certificate approval bridge (T406)", () => {
  it("refuses non-loopback pairingAdminUrl at startup", () => {
    const dir = makeTmpDir();
    try {
      assert.throws(
        () =>
          createPortalServer({
            host: "127.0.0.1",
            port: 0,
            dir,
            me: "owner",
            token: "test-tok",
            pairingAdminUrl: "http://192.0.2.10:8183",
            pairingAdminSecret: "s".repeat(40),
            startPresence: false,
            watchArchive: false,
            log: () => {},
          }),
        /loopback/i,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gates /pair and /api/pair/* behind portal auth + same-origin, proxies to loopback admin, and never leaks secret", async () => {
    const dir = makeTmpDir();
    const adminSecret = crypto.randomBytes(24).toString("hex");
    const secretFile = path.join(dir, "admin.secret");
    fs.writeFileSync(secretFile, `${adminSecret}\n`, { mode: 0o600 });

    const adminCalls = [];
    const mockAdmin = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        adminCalls.push({ url: req.url, auth: req.headers.authorization, body });
        if (req.headers.authorization !== `Bearer ${adminSecret}`) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        if (req.url === "/admin/lookup") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              pair_id: "a".repeat(32),
              device_name: "Test Phone",
              fingerprint: "1111:2222:3333:4444",
              app: "stewards-app",
              scopes: ["offload:use"],
              expires_at: Date.now() + 300_000,
              secret_should_not_pass: adminSecret,
            }),
          );
          return;
        }
        if (req.url === "/admin/approve") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              device_id: "dev_0123456789abcdef01234567",
              device_name: "Test Phone",
              fingerprint: "1111:2222:3333:4444",
              app: "stewards-app",
              not_after: Date.now() + 90 * 86_400_000,
            }),
          );
          return;
        }
        if (req.url === "/admin/reject") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, status: "rejected" }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise((r) => mockAdmin.listen(0, "127.0.0.1", r));
    const adminPort = mockAdmin.address().port;

    const portal = createPortalServer({
      host: "127.0.0.1",
      port: 0,
      dir,
      me: "owner",
      token: "test-tok",
      pairingAdminUrl: `http://127.0.0.1:${adminPort}`,
      pairingAdminSecretFile: secretFile,
      startPresence: false,
      watchArchive: false,
      log: () => {},
    });
    const addr = await portal.listen();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    portal.setPublicUrl(baseUrl);

    try {
      // Unauthenticated requests refused
      const unauthHtml = await fetch(`${baseUrl}/pair`);
      assert.equal(unauthHtml.status, 401);
      const unauthApi = await fetch(`${baseUrl}/api/pair/lookup`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: baseUrl },
        body: JSON.stringify({ code: "123456" }),
      });
      assert.equal(unauthApi.status, 401);
      assert.equal(adminCalls.length, 0);

      // Sign in as portal owner
      const cookie = await signInPortal(baseUrl, portal.auth);

      // Cross-origin POST refused
      const xOrigin = await fetch(`${baseUrl}/api/pair/lookup`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
          origin: "http://evil.example",
        },
        body: JSON.stringify({ code: "123456" }),
      });
      assert.equal(xOrigin.status, 403);
      assert.equal(adminCalls.length, 0);

      // GET /pair returns page and never exposes secret
      const pairPage = await fetch(`${baseUrl}/pair`, { headers: { cookie } });
      assert.equal(pairPage.status, 200);
      const html = await pairPage.text();
      assert.ok(html.includes("Pair a device"));
      assert.ok(!html.includes(adminSecret));

      // Lookup proxies to loopback admin and filters fields
      const lookup = await fetch(`${baseUrl}/api/pair/lookup`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin: baseUrl },
        body: JSON.stringify({ code: "123456" }),
      });
      assert.equal(lookup.status, 200);
      const lText = await lookup.text();
      assert.ok(!lText.includes(adminSecret));
      const lJson = JSON.parse(lText);
      assert.equal(lJson.device_name, "Test Phone");
      assert.equal(lJson.fingerprint, "1111:2222:3333:4444");
      assert.equal(lJson.secret_should_not_pass, undefined);

      // Approve proxies pair_id, code, and owner name
      const approve = await fetch(`${baseUrl}/api/pair/approve`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin: baseUrl },
        body: JSON.stringify({ pair_id: "a".repeat(32), code: "123456" }),
      });
      assert.equal(approve.status, 200);
      const aJson = await approve.json();
      assert.equal(aJson.device_id, "dev_0123456789abcdef01234567");
      assert.equal(adminCalls[1].body.approved_by, "owner");

      // Reject proxies pair_id, code, and owner name
      const reject = await fetch(`${baseUrl}/api/pair/reject`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin: baseUrl },
        body: JSON.stringify({ pair_id: "a".repeat(32), code: "123456" }),
      });
      assert.equal(reject.status, 200);
      assert.equal((await reject.json()).status, "rejected");
      assert.equal(adminCalls[2].body.rejected_by, "owner");
    } finally {
      await portal.close();
      await new Promise((r) => mockAdmin.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Finding 2: paired human with portal:access only (no pair:approve) is refused on /pair and all /api/pair/* routes", async () => {
    const dir = makeTmpDir();
    const adminSecret = crypto.randomBytes(24).toString("hex");
    const secretFile = path.join(dir, "admin.secret");
    fs.writeFileSync(secretFile, `${adminSecret}\n`, { mode: 0o600 });

    const rosterKey = generateDeviceKeyPair("ed25519");
    const viewerKey = generateDeviceKeyPair("ed25519");
    const approverKey = generateDeviceKeyPair("ed25519");

    const devicesFile = path.join(dir, "devices.json");
    const env = signProjectionEnvelope(
      {
        v: PROTOCOL_VERSION,
        app: "chillacks",
        version: 1,
        generated_at: Date.now(),
        expires_at: Date.now() + 300_000,
        devices: [
          {
            device_id: "dev_viewer_human_00000001",
            device_kind: "human",
            device_name: "Read-only Tablet",
            alg: "ed25519",
            pubkey: viewerKey.publicKey,
            fingerprint: viewerKey.fingerprint,
            app: "chillacks",
            scopes: ["portal:access"],
            status: "active",
            approved_by: "owner",
          },
          {
            device_id: "dev_approver_human_000002",
            device_kind: "human",
            device_name: "Owner Approver",
            alg: "ed25519",
            pubkey: approverKey.publicKey,
            fingerprint: approverKey.fingerprint,
            app: "chillacks",
            scopes: ["portal:access", "pair:approve"],
            status: "active",
            approved_by: "owner",
          },
        ],
      },
      rosterKey.privateKeyPem,
    );
    fs.writeFileSync(devicesFile, JSON.stringify(env));

    const adminCalls = [];
    const mockAdmin = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        adminCalls.push(req.url);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            pair_id: "b".repeat(32),
            device_name: "New Phone",
            fingerprint: "AAAA:BBBB:CCCC:DDDD",
            app: "stewards-app",
            scopes: ["offload:use"],
            expires_at: Date.now() + 300_000,
            device_id: "dev_999999999999999999999999",
            not_after: Date.now() + 90 * 86_400_000,
            status: "rejected",
          }),
        );
      });
    });
    await new Promise((r) => mockAdmin.listen(0, "127.0.0.1", r));
    const adminPort = mockAdmin.address().port;

    const portal = createPortalServer({
      host: "127.0.0.1",
      port: 0,
      dir,
      me: "owner",
      token: "test-tok",
      devicesFile,
      rosterPubkey: rosterKey.publicKey,
      pairingStateFile: "memory",
      pairingAdminUrl: `http://127.0.0.1:${adminPort}`,
      pairingAdminSecretFile: secretFile,
      startPresence: false,
      watchArchive: false,
      log: () => {},
    });
    const addr = await portal.listen();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    portal.setPublicUrl(baseUrl);

    async function authDevice(deviceId, keyPair) {
      const ch = await fetch(`${baseUrl}/v1/auth/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: baseUrl },
        body: JSON.stringify({ device_id: deviceId }),
      });
      assert.equal(ch.status, 200);
      const chJson = await ch.json();
      const msg = buildAuthMessage({
        app: "chillacks",
        device_id: deviceId,
        challenge_id: chJson.challenge_id,
        nonce: chJson.nonce,
        expires_at: chJson.expires_at,
      });
      const sig = signMessage("ed25519", keyPair.privateKeyPem, msg);
      const ver = await fetch(`${baseUrl}/v1/auth/verify`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: baseUrl },
        body: JSON.stringify({
          device_id: deviceId,
          challenge_id: chJson.challenge_id,
          signature: sig,
        }),
      });
      assert.equal(ver.status, 200);
      return (await ver.json()).session_token;
    }

    try {
      // 1. Paired human with portal:access ONLY (no pair:approve) -> 403 on /pair and all three APIs
      const viewerTok = await authDevice("dev_viewer_human_00000001", viewerKey);
      const vHtml = await fetch(`${baseUrl}/pair`, {
        headers: { authorization: `Bearer ${viewerTok}` },
      });
      assert.equal(vHtml.status, 403);

      for (const apiPath of ["/api/pair/lookup", "/api/pair/approve", "/api/pair/reject"]) {
        const r = await fetch(`${baseUrl}${apiPath}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${viewerTok}`,
            origin: baseUrl,
          },
          body: JSON.stringify({ pair_id: "b".repeat(32), code: "123456" }),
        });
        assert.equal(r.status, 403, `${apiPath} must refuse portal:access without pair:approve`);
        const j = await r.json();
        assert.equal(j.error, "pair_approve_scope_required");
      }
      assert.equal(adminCalls.length, 0, "loopback admin must never be called without pair:approve");

      // 2. Paired human WITH portal:access + pair:approve -> 200 on /pair and /api/pair/lookup
      const approverTok = await authDevice("dev_approver_human_000002", approverKey);
      const aHtml = await fetch(`${baseUrl}/pair`, {
        headers: { authorization: `Bearer ${approverTok}` },
      });
      assert.equal(aHtml.status, 200);
      const aLookup = await fetch(`${baseUrl}/api/pair/lookup`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${approverTok}`,
          origin: baseUrl,
        },
        body: JSON.stringify({ code: "123456" }),
      });
      assert.equal(aLookup.status, 200);
      assert.equal(adminCalls.length, 1);
    } finally {
      await portal.close();
      await new Promise((r) => mockAdmin.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
