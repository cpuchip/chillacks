#!/usr/bin/env node
/**
 * pairing/seat-auth.mjs: shared seat sign-in client for House Device Pairing v1.
 *
 * One zero-dependency library used by chillacks listeners directly and by
 * muster's local MCP auth proxy next. Holds zero secrets, zero hostnames, and
 * zero hardcoded paths: private keys stay in each seat's own key file, and
 * 15-minute session tokens stay strictly in memory.
 *
 * Capabilities:
 * - Load or generate a seat's Ed25519/P-256 key pair file (mode 0600, never
 *   overwritten unless --force) plus public-only sidecar metadata (<key>.json).
 * - Authenticate via POST /v1/auth/challenge + /v1/auth/verify, verifying the
 *   server's app matches our configured app before signing.
 * - Cache the short-lived session token in memory, refresh proactively before
 *   expiry, deduplicate concurrent refreshes, and refresh transparently on 401.
 * - Distinguish transient failures (503 projection_stale, 429, 5xx, network)
 *   from definitive key refusal (401 invalid_signature/unknown_device,
 *   403 device_revoked/wrong_app) and raise a foreman alarm on refusal.
 * - Support one-time voucher enrollment (init -> reveal -> vouch -> verify).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROTOCOL_VERSION,
  buildAuthMessage,
  buildPopMessage,
  computeCommitment,
  generateDeviceKeyPair,
  normalizeRequestFields,
  publicKeyFingerprint,
  randomHex,
  signBytes,
  toBase64Url,
} from "./crypto.mjs";

const SEAT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DEFAULT_REFRESH_SKEW_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_FOREMAN = "workspace-basecamp";

const REFUSAL_CODES = new Set([
  "unknown_device",
  "device_revoked",
  "invalid_signature",
  "wrong_app",
  "device_not_found",
  "pubkey_revoked",
]);

export class SeatKeyRefusedError extends Error {
  constructor(code, message, { status = 403, app = null, seatName = null, deviceId = null, detail = null } = {}) {
    super(message);
    this.name = "SeatKeyRefusedError";
    this.code = code;
    this.status = status;
    this.app = app;
    this.seatName = seatName;
    this.deviceId = deviceId;
    this.detail = detail;
    this.refused = true;
    this.auth = true;
  }
}

export class SeatTransientAuthError extends Error {
  constructor(code, message, { status = 503, cause = null } = {}) {
    super(message);
    this.name = "SeatTransientAuthError";
    this.code = code;
    this.status = status;
    this.retryable = true;
    if (cause) this.cause = cause;
  }
}

export function defaultSeatKeyPath(seatName, { homeDir = os.homedir() } = {}) {
  const clean = String(seatName || "").trim();
  if (!SEAT_NAME_RE.test(clean)) {
    throw new Error(`Invalid seat name for key path: ${JSON.stringify(String(seatName || "").slice(0, 64))}`);
  }
  return path.join(homeDir, ".stewards", "keys", `${clean}.pem`);
}

export function metaPathForKey(keyFile) {
  return `${keyFile}.json`;
}

export function deriveKeyInfoFromPem(privateKeyPem) {
  const priv = crypto.createPrivateKey(privateKeyPem);
  let alg;
  if (priv.asymmetricKeyType === "ed25519") {
    alg = "ed25519";
  } else if (priv.asymmetricKeyType === "ec" && priv.asymmetricKeyDetails?.namedCurve === "prime256v1") {
    alg = "ecdsa-p256-sha256";
  } else {
    throw new Error(`Unsupported private key type: ${priv.asymmetricKeyType}`);
  }
  const pub = crypto.createPublicKey(priv);
  const spkiDer = pub.export({ format: "der", type: "spki" });
  const publicKey = toBase64Url(spkiDer);
  return {
    alg,
    publicKey,
    privateKeyPem: String(privateKeyPem),
    fingerprint: publicKeyFingerprint(publicKey),
  };
}

export function readSeatMeta(keyFile) {
  if (!keyFile) return null;
  const mp = metaPathForKey(keyFile);
  if (!fs.existsSync(mp)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(mp, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Atomic write of public-only seat key metadata (<keyFile>.json).
 * Never writes private key bytes or session tokens.
 */
export function saveSeatMeta(keyFile, patch) {
  const mp = metaPathForKey(keyFile);
  const prev = readSeatMeta(keyFile) || {};
  const mergedApps = {
    ...(prev.apps && typeof prev.apps === "object" ? prev.apps : {}),
    ...(patch.apps && typeof patch.apps === "object" ? patch.apps : {}),
  };
  const next = {
    v: 1,
    alg: patch.alg ?? prev.alg ?? null,
    pubkey: patch.pubkey ?? prev.pubkey ?? null,
    fingerprint: patch.fingerprint ?? prev.fingerprint ?? null,
    seat_name: patch.seat_name ?? prev.seat_name ?? null,
    apps: mergedApps,
  };
  fs.mkdirSync(path.dirname(mp), { recursive: true });
  const tmp = `${mp}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, mp);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
  return next;
}

export function loadSeatKey(keyFile) {
  const pem = fs.readFileSync(keyFile, "utf8");
  const info = deriveKeyInfoFromPem(pem);
  const meta = readSeatMeta(keyFile);
  return { ...info, keyFile, meta };
}

/**
 * Ensures a seat private key file exists at `keyFile`. Refuses to overwrite an
 * existing file unless `force: true` (exclusive wx create when creating).
 */
export function ensureSeatKey(keyFile, { alg = "ed25519", force = false } = {}) {
  if (!force && fs.existsSync(keyFile)) {
    return loadSeatKey(keyFile);
  }
  const pair = generateDeviceKeyPair(alg);
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  if (force) {
    const tmp = `${keyFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmp, pair.privateKeyPem, { mode: 0o600 });
      fs.renameSync(tmp, keyFile);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      throw err;
    }
  } else {
    const fd = fs.openSync(keyFile, "wx", 0o600);
    try {
      fs.writeSync(fd, pair.privateKeyPem);
    } finally {
      fs.closeSync(fd);
    }
  }
  return { ...pair, keyFile, meta: readSeatMeta(keyFile) };
}

function resolveDeviceIdFromMeta(meta, app) {
  if (!meta || typeof meta !== "object") return null;
  if (app && meta.apps && typeof meta.apps === "object" && meta.apps[app]?.device_id) {
    return String(meta.apps[app].device_id);
  }
  if (typeof meta.device_id === "string" && meta.device_id) {
    return meta.device_id;
  }
  return null;
}

/**
 * Builds an alarm handler that logs clearly to stderr and optionally delivers
 * a structured alert to the foreman (workspace-basecamp by default).
 */
export function createForemanAlarm({
  foreman = process.env.CHILLACKS_FOREMAN || DEFAULT_FOREMAN,
  log = (msg) => console.error(msg),
  notify = null,
} = {}) {
  return async function alarm(info) {
    const line =
      `[seat-auth] ALARM -> ${foreman}: seat "${info.seatName}" key refused by app "${info.app}" ` +
      `(device=${info.deviceId || "unknown"}, fp=${info.fingerprint || "unknown"}, ` +
      `status=${info.status}, code=${info.code}): ${info.message}`;
    try {
      log(line);
    } catch {}
    if (typeof notify === "function") {
      try {
        await notify({ ...info, foreman, text: line });
      } catch (err) {
        try {
          log(`[seat-auth] alarm delivery failed: ${err?.message || err}`);
        } catch {}
      }
    }
    return { foreman, line, ...info };
  };
}

function isBodyReplayable(body) {
  if (body === undefined || body === null) return true;
  if (typeof body === "string") return true;
  if (Buffer.isBuffer(body) || body instanceof Uint8Array || body instanceof ArrayBuffer) return true;
  if (body instanceof URLSearchParams) return true;
  return false;
}

/**
 * Shared seat sign-in client for House Device Pairing v1.
 *
 * Used directly by chillacks listeners (channel.mjs, watch.mjs, bridges, portal)
 * and reused verbatim by muster's MCP auth proxy.
 */
export function createSeatAuthClient({
  baseUrl,
  app,
  seatName,
  keyFile = null,
  keyPair = null,
  deviceId = null,
  refreshSkewMs = DEFAULT_REFRESH_SKEW_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetch: fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  foreman = process.env.CHILLACKS_FOREMAN || DEFAULT_FOREMAN,
  onKeyRefused = null,
  log = (msg) => console.error(msg),
} = {}) {
  if (!baseUrl || typeof baseUrl !== "string") {
    throw new Error("seat-auth: baseUrl is required");
  }
  if (!app || typeof app !== "string") {
    throw new Error("seat-auth: app is required");
  }
  if (!seatName || typeof seatName !== "string") {
    throw new Error("seat-auth: seatName is required");
  }
  const cleanBase = baseUrl.replace(/\/+$/, "");

  let loadedKey = null;
  let currentDeviceId = deviceId || null;
  let sessionToken = null;
  let sessionExpiresAt = 0;
  let sessionTtlMs = 0;
  let refreshPromise = null;
  let refusedState = null;
  let alarmRaised = false;
  let lastAlarm = null;

  const alarmFn =
    typeof onKeyRefused === "function"
      ? onKeyRefused
      : createForemanAlarm({ foreman, log });

  function getKey() {
    if (loadedKey) return loadedKey;
    if (keyPair) {
      loadedKey =
        keyPair.publicKey && keyPair.alg && keyPair.fingerprint
          ? { ...keyPair, meta: null }
          : { ...deriveKeyInfoFromPem(keyPair.privateKeyPem), meta: null };
      return loadedKey;
    }
    const targetFile = keyFile || defaultSeatKeyPath(seatName);
    loadedKey = loadSeatKey(targetFile);
    if (!currentDeviceId) {
      currentDeviceId = resolveDeviceIdFromMeta(loadedKey.meta, app);
    }
    return loadedKey;
  }

  function getDeviceId() {
    if (currentDeviceId) return currentDeviceId;
    if (keyFile || !keyPair) {
      const targetFile = keyFile || defaultSeatKeyPath(seatName);
      const meta = readSeatMeta(targetFile);
      currentDeviceId = resolveDeviceIdFromMeta(meta, app);
    }
    return currentDeviceId;
  }

  async function reqJson(method, route, { body = null, headers = {} } = {}) {
    const hdrs = { ...headers };
    if (body !== null && !hdrs["content-type"] && !hdrs["Content-Type"]) {
      hdrs["content-type"] = "application/json";
    }
    let res;
    try {
      res = await fetchImpl(`${cleanBase}${route}`, {
        method,
        headers: hdrs,
        body: body !== null ? JSON.stringify(body) : undefined,
        redirect: "error",
        ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      });
    } catch (err) {
      throw new SeatTransientAuthError("network_error", `auth request ${method} ${route} failed: ${err?.message || err}`, {
        status: 0,
        cause: err,
      });
    }
    let data = {};
    try {
      const text = await res.text();
      data = text ? JSON.parse(text) : {};
    } catch {
      data = {};
    }
    return { status: res.status, ok: res.ok, data };
  }

  async function raiseRefusal(code, message, status, detail = null) {
    sessionToken = null;
    sessionExpiresAt = 0;
    const key = (() => {
      try { return getKey(); } catch { return null; }
    })();
    const info = {
      seatName,
      app,
      deviceId: getDeviceId(),
      fingerprint: key?.fingerprint || null,
      status,
      code,
      message,
      detail,
      at: new Date(now()).toISOString(),
    };
    refusedState = info;
    if (!alarmRaised) {
      alarmRaised = true;
      lastAlarm = info;
      try {
        await alarmFn(info);
      } catch {}
    }
    throw new SeatKeyRefusedError(code, message, {
      status,
      app,
      seatName,
      deviceId: info.deviceId,
      detail,
    });
  }

  async function handleAuthFailure(res, stage) {
    const code = String(res.data?.error || `http_${res.status}`);
    const message = String(res.data?.message || res.data?.error || `${stage} returned HTTP ${res.status}`);
    if (res.status === 503 || code === "projection_stale" || res.status === 429 || res.status >= 500) {
      throw new SeatTransientAuthError(code, message, { status: res.status });
    }
    // Only explicit refusal codes mean this key is permanently refused; transient
    // 401/403/404 responses (such as a lost or expired challenge across a hub
    // restart, or a hub starting without pairing enabled) retry with backoff.
    if (REFUSAL_CODES.has(code)) {
      await raiseRefusal(code, message, res.status, res.data);
    }
    throw new SeatTransientAuthError(code, message, { status: res.status });
  }

  async function doAuthenticate() {
    const key = getKey();
    const devId = getDeviceId();
    if (!devId) {
      await raiseRefusal(
        "missing_device_id",
        `No enrolled device_id for seat "${seatName}" on app "${app}"`,
        401,
      );
    }

    const chRes = await reqJson("POST", "/v1/auth/challenge", {
      body: { device_id: devId },
    });
    if (!chRes.ok) {
      await handleAuthFailure(chRes, "challenge");
    }

    const { challenge_id, nonce, app: serverApp } = chRes.data;
    if (typeof challenge_id !== "string" || typeof nonce !== "string") {
      throw new SeatTransientAuthError("invalid_challenge_response", "Challenge response missing challenge_id or nonce", {
        status: chRes.status,
      });
    }
    // Always bind to our own configured app; refuse a challenge naming another app.
    if (serverApp !== undefined && serverApp !== app) {
      await raiseRefusal(
        "wrong_app",
        `Refusing to sign auth challenge for unexpected app "${String(serverApp)}" (configured app is "${app}")`,
        403,
        { serverApp },
      );
    }

    const authMsg = buildAuthMessage({
      app,
      device_id: devId,
      challenge_id,
      nonce,
    });
    const signature = signBytes(key.alg, key.privateKeyPem, authMsg);

    const verRes = await reqJson("POST", "/v1/auth/verify", {
      body: {
        device_id: devId,
        challenge_id,
        signature,
      },
    });
    if (!verRes.ok) {
      await handleAuthFailure(verRes, "verify");
    }

    const token = verRes.data?.session_token;
    const expiresAt = Number(verRes.data?.expires_at || 0);
    if (typeof token !== "string" || !token || !Number.isFinite(expiresAt) || expiresAt <= now()) {
      throw new SeatTransientAuthError("invalid_verify_response", "Verify response missing valid session_token or expires_at", {
        status: verRes.status,
      });
    }

    sessionToken = token;
    sessionExpiresAt = expiresAt;
    sessionTtlMs = Math.max(1, expiresAt - now());
    refusedState = null;
    alarmRaised = false;
    return {
      sessionToken,
      expiresAt: sessionExpiresAt,
      deviceId: devId,
      scopes: verRes.data?.scopes || [],
    };
  }

  function isSessionFresh() {
    if (!sessionToken || !sessionExpiresAt) return false;
    const skew = Math.min(refreshSkewMs, Math.floor(sessionTtlMs / 2));
    return now() < sessionExpiresAt - skew;
  }

  async function authenticate() {
    if (!refreshPromise) {
      refreshPromise = doAuthenticate().finally(() => {
        refreshPromise = null;
      });
    }
    return refreshPromise;
  }

  async function getSessionToken({ forceRefresh = false } = {}) {
    if (!forceRefresh && isSessionFresh()) {
      return sessionToken;
    }
    const res = await authenticate();
    return res.sessionToken;
  }

  function invalidateSession() {
    sessionToken = null;
    sessionExpiresAt = 0;
  }

  async function authHeaders({ forceRefresh = false, extra = {} } = {}) {
    const token = await getSessionToken({ forceRefresh });
    return {
      ...extra,
      authorization: `Bearer ${token}`,
    };
  }

  /**
   * Executes an authenticated HTTP request. Automatically refreshes the
   * 15-minute session before expiry and retries once on HTTP 401.
   */
  async function fetchWithAuth(urlOrPath, init = {}) {
    const target = /^https?:\/\//i.test(urlOrPath) ? urlOrPath : `${cleanBase}${urlOrPath}`;
    const baseHeaders = { ...(init.headers || {}) };
    const token = await getSessionToken();
    const firstHeaders = { ...baseHeaders, authorization: `Bearer ${token}` };
    const firstRes = await fetchImpl(target, {
      ...init,
      headers: firstHeaders,
      redirect: init.redirect ?? "error",
    });
    if (firstRes.status !== 401 || !isBodyReplayable(init.body)) {
      return firstRes;
    }
    // Drain/cancel unread body before retrying once with a fresh session.
    try { await firstRes.body?.cancel?.(); } catch {}
    invalidateSession();
    const freshToken = await getSessionToken({ forceRefresh: true });
    const retryHeaders = { ...baseHeaders, authorization: `Bearer ${freshToken}` };
    return fetchImpl(target, {
      ...init,
      headers: retryHeaders,
      redirect: init.redirect ?? "error",
    });
  }

  /**
   * One-time seat enrollment via legacy voucher (init -> reveal -> vouch -> verify).
   * Writes only public metadata to <keyFile>.json; verifies a 15-min session works.
   */
  async function vouchEnroll({
    voucherToken,
    scopes = ["chat:read", "chat:send"],
    deviceName = seatName,
    alg = "ed25519",
  } = {}) {
    if (!voucherToken || typeof voucherToken !== "string") {
      throw new Error("vouchEnroll requires voucherToken");
    }
    const targetFile = keyFile || (!keyPair ? defaultSeatKeyPath(seatName) : null);
    if (!loadedKey) {
      loadedKey = keyPair ? getKey() : ensureSeatKey(targetFile, { alg });
    }
    const key = loadedKey;
    const reqFields = normalizeRequestFields({
      v: PROTOCOL_VERSION,
      app,
      device_kind: "seat",
      device_name: deviceName,
      scopes,
      alg: key.alg,
      pubkey: key.publicKey,
    });
    const rD = randomHex(32);
    const commitD = computeCommitment(reqFields, rD);

    const initRes = await reqJson("POST", "/v1/pair/init", {
      body: { ...reqFields, commit_d: commitD },
    });
    if (!initRes.ok) {
      throw new Error(`pair/init failed (${initRes.status}): ${initRes.data?.error} - ${initRes.data?.message}`);
    }
    const { request_id, r_s } = initRes.data;
    const popMsg = buildPopMessage({ request_id, commit_d: commitD, r_d: rD, r_s });
    const popSig = signBytes(key.alg, key.privateKeyPem, popMsg);

    const revealRes = await reqJson("POST", "/v1/pair/reveal", {
      body: { request_id, r_d: rD, pop_sig: popSig },
    });
    if (!revealRes.ok) {
      throw new Error(`pair/reveal failed (${revealRes.status}): ${revealRes.data?.error} - ${revealRes.data?.message}`);
    }

    const vouchRes = await reqJson("POST", "/v1/pair/vouch", {
      headers: { authorization: `Voucher ${voucherToken.trim()}` },
      body: {
        request_id,
        fingerprint: key.fingerprint,
      },
    });
    if (!vouchRes.ok) {
      throw new Error(`pair/vouch failed (${vouchRes.status}): ${vouchRes.data?.error} - ${vouchRes.data?.message}`);
    }
    if (vouchRes.data?.fingerprint !== key.fingerprint) {
      throw new Error(
        `Vouched fingerprint mismatch: expected ${key.fingerprint}, got ${String(vouchRes.data?.fingerprint)}`,
      );
    }
    currentDeviceId = vouchRes.data.device_id;
    let metaPath = null;
    if (targetFile) {
      saveSeatMeta(targetFile, {
        alg: key.alg,
        pubkey: key.publicKey,
        fingerprint: key.fingerprint,
        seat_name: deviceName,
        apps: {
          [app]: {
            device_id: currentDeviceId,
            enrolled_at: new Date(now()).toISOString(),
          },
        },
      });
      metaPath = metaPathForKey(targetFile);
    }

    // Immediately verify a 15-minute challenge-response session succeeds.
    const verified = await authenticate();
    return {
      deviceId: currentDeviceId,
      fingerprint: key.fingerprint,
      expiresAt: verified.expiresAt,
      metaPath,
    };
  }

  return {
    app,
    seatName,
    baseUrl: cleanBase,
    getDeviceId,
    getFingerprint: () => getKey().fingerprint,
    getSessionState: () => ({
      active: isSessionFresh(),
      expiresAt: sessionExpiresAt || null,
      deviceId: getDeviceId(),
      refused: Boolean(refusedState),
      lastAlarm,
    }),
    authenticate,
    getSessionToken,
    invalidateSession,
    authHeaders,
    fetchWithAuth,
    vouchEnroll,
  };
}

/**
 * Dual-accept chillacks client auth resolver shared by channel.mjs, watch.mjs,
 * bridges, seat-tools.mjs, and portal.mjs.
 *
 * Uses pairing key auth when CHILLACKS_KEY_FILE is set (fatal if unreadable),
 * or when ~/.stewards/keys/<seat>.pem exists with an enrolled chillacks device_id
 * (unless CHILLACKS_AUTH_MODE=legacy). Falls back to legacy static token auth
 * during the dual-accept migration window.
 */
export function createChillacksClientAuth({
  hub,
  seat,
  archiveDir = process.env.CHILLACKS_ARCHIVE || path.join(os.homedir(), ".stewards", "chillacks"),
  tokensFile = process.env.CHILLACKS_TOKENS || null,
  tokenFile = process.env.CHILLACKS_TOKEN_FILE || null,
  token = null,
  keyFile = process.env.CHILLACKS_KEY_FILE || null,
  deviceId = process.env.CHILLACKS_DEVICE_ID || null,
  foreman = process.env.CHILLACKS_FOREMAN || DEFAULT_FOREMAN,
  onKeyRefused = null,
  fetch: fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  log = (msg) => console.error(msg),
  allowTokenless = false,
  checkHomeSeatToken = false,
  preferEnvToken = false,
} = {}) {
  const authMode = String(process.env.CHILLACKS_AUTH_MODE || "").toLowerCase();

  function readLegacyToken() {
    if (token) return token;
    if (tokenFile) {
      let t = "";
      try { t = fs.readFileSync(tokenFile, "utf8").trim(); } catch {}
      if (!t) {
        throw new Error(
          `CHILLACKS_TOKEN_FILE is set and holds no readable token (${tokenFile}); refusing to fall back to another token`,
        );
      }
      return t;
    }
    if (preferEnvToken && process.env.CHILLACKS_TOKEN) {
      return process.env.CHILLACKS_TOKEN;
    }
    if (checkHomeSeatToken && seat) {
      try {
        const t = fs.readFileSync(path.join(os.homedir(), ".stewards", seat, "chillacks.token"), "utf8").trim();
        if (t) return t;
      } catch {}
    }
    if (seat) {
      const tf = tokensFile || path.join(archiveDir, "tokens.json");
      try {
        const d = JSON.parse(fs.readFileSync(tf, "utf8"));
        const v = d[seat];
        const t = typeof v === "string" ? v : v && v.token ? v.token : "";
        if (t) return t;
      } catch {}
    }
    return process.env.CHILLACKS_TOKEN || "";
  }

  let resolvedKeyFile = null;
  let resolvedDeviceId = deviceId || null;

  if (authMode !== "legacy") {
    if (keyFile) {
      if (!fs.existsSync(keyFile)) {
        throw new Error(`CHILLACKS_KEY_FILE is set and cannot be read (${keyFile}); refusing to fall back`);
      }
      resolvedKeyFile = keyFile;
      if (!resolvedDeviceId) {
        resolvedDeviceId = resolveDeviceIdFromMeta(readSeatMeta(keyFile), "chillacks");
      }
    } else if (seat && SEAT_NAME_RE.test(seat)) {
      const candidate = defaultSeatKeyPath(seat);
      if (fs.existsSync(candidate)) {
        const candidateDevId = resolvedDeviceId || resolveDeviceIdFromMeta(readSeatMeta(candidate), "chillacks");
        if (candidateDevId) {
          resolvedKeyFile = candidate;
          resolvedDeviceId = candidateDevId;
        }
      }
    }
  }

  if (resolvedKeyFile) {
    // During dual-accept migration (CHILLACKS_AUTH_MODE !== "pairing"), keep any
    // readable legacy token ready ONLY as a fallback when this key's device_id is
    // unknown/not yet in the server's projection (never on explicit device_revoked).
    const fallbackLegacyToken =
      authMode === "pairing"
        ? ""
        : (() => {
            try { return readLegacyToken(); } catch { return ""; }
          })();
    const client = createSeatAuthClient({
      baseUrl: hub,
      app: "chillacks",
      seatName: seat,
      keyFile: resolvedKeyFile,
      deviceId: resolvedDeviceId,
      foreman,
      onKeyRefused,
      fetch: fetchImpl,
      now,
      log,
    });
    const canFallbackToLegacy = (err) =>
      Boolean(
        fallbackLegacyToken &&
        ((err instanceof SeatKeyRefusedError &&
          (err.code === "unknown_device" || err.code === "missing_device_id")) ||
          (err instanceof SeatTransientAuthError &&
            err.status === 503 &&
            err.code === "projection_stale")),
      );
    let loggedFallback = false;
    const noteFallback = (err) => {
      if (!loggedFallback) {
        loggedFallback = true;
        try {
          log(
            `[seat-auth] seat "${seat}" key not in server projection (${err.code}); falling back to legacy token during dual-accept`,
          );
        } catch {}
      }
    };
    return {
      mode: "pairing",
      client,
      legacyToken: fallbackLegacyToken,
      async getHeaders(extra = {}) {
        try {
          return await client.authHeaders({ extra });
        } catch (err) {
          if (canFallbackToLegacy(err)) {
            noteFallback(err);
            return { ...extra, "x-chillacks-token": fallbackLegacyToken };
          }
          throw err;
        }
      },
      async fetch(urlOrPath, init = {}) {
        try {
          return await client.fetchWithAuth(urlOrPath, init);
        } catch (err) {
          if (canFallbackToLegacy(err)) {
            noteFallback(err);
            const target = /^https?:\/\//i.test(urlOrPath) ? urlOrPath : `${hub.replace(/\/+$/, "")}${urlOrPath}`;
            return fetchImpl(target, {
              ...init,
              headers: { ...(init.headers || {}), "x-chillacks-token": fallbackLegacyToken },
              redirect: init.redirect ?? "error",
            });
          }
          throw err;
        }
      },
      invalidate() {
        client.invalidateSession();
      },
      async vouch(voucherToken, opts = {}) {
        return client.vouchEnroll({ voucherToken: voucherToken || readLegacyToken(), ...opts });
      },
    };
  }

  const legacyToken = readLegacyToken();
  if (!legacyToken && !allowTokenless) {
    throw new Error(
      `no chillacks token or key for seat ${seat || "(unnamed)"} (CHILLACKS_KEY_FILE, CHILLACKS_TOKEN_FILE, tokens.json, or CHILLACKS_TOKEN)`,
    );
  }

  return {
    mode: legacyToken ? "legacy" : "none",
    client: null,
    legacyToken,
    async getHeaders(extra = {}) {
      return legacyToken ? { ...extra, "x-chillacks-token": legacyToken } : { ...extra };
    },
    async fetch(urlOrPath, init = {}) {
      const target = /^https?:\/\//i.test(urlOrPath) ? urlOrPath : `${hub.replace(/\/+$/, "")}${urlOrPath}`;
      const hdrs = {
        ...(init.headers || {}),
        ...(legacyToken ? { "x-chillacks-token": legacyToken } : {}),
      };
      return fetchImpl(target, {
        ...init,
        headers: hdrs,
        redirect: init.redirect ?? "error",
      });
    },
    invalidate() {},
    async vouch(voucherToken, { keyPath = null, scopes = ["chat:read", "chat:send"] } = {}) {
      const targetKey = keyPath || keyFile || defaultSeatKeyPath(seat);
      const client = createSeatAuthClient({
        baseUrl: hub,
        app: "chillacks",
        seatName: seat,
        keyFile: targetKey,
        foreman,
        onKeyRefused,
        fetch: fetchImpl,
        now,
        log,
      });
      return client.vouchEnroll({ voucherToken: voucherToken || legacyToken, scopes });
    },
  };
}

// --- CLI: keygen | vouch | verify -------------------------------------------
function argValue(argv, flag, fallback = "") {
  const i = argv.indexOf(flag);
  return i !== -1 && i + 1 < argv.length ? argv[i + 1] : fallback;
}

async function runCli(argv) {
  const [cmd] = argv;
  if (cmd === "keygen") {
    const seat = argValue(argv, "--seat", process.env.CHILLACKS_AGENT || "");
    const keyPath = argValue(argv, "--key") || (seat ? defaultSeatKeyPath(seat) : "");
    const alg = argValue(argv, "--alg", "ed25519");
    const force = argv.includes("--force");
    if (!keyPath) {
      console.error("usage: seat-auth.mjs keygen --seat <name> [--key <path>] [--alg ed25519] [--force]");
      process.exit(2);
    }
    const key = ensureSeatKey(keyPath, { alg, force });
    console.log(JSON.stringify({
      ...(seat ? { seat } : {}),
      key_file: key.keyFile,
      alg: key.alg,
      public_key: key.publicKey,
      fingerprint: key.fingerprint,
    }, null, 2));
    return;
  }

  if (cmd === "vouch") {
    const hub = argValue(argv, "--hub", process.env.CHILLACKS_HUB || "http://127.0.0.1:8790");
    const app = argValue(argv, "--app", "chillacks");
    const seat = argValue(argv, "--seat", process.env.CHILLACKS_AGENT || "");
    const keyPath = argValue(argv, "--key", process.env.CHILLACKS_KEY_FILE || (seat ? defaultSeatKeyPath(seat) : ""));
    const tokenFile = argValue(argv, "--token-file", process.env.CHILLACKS_TOKEN_FILE || "");
    const scopesRaw = argValue(argv, "--scopes", "chat:read,chat:send");
    const scopes = scopesRaw.split(",").map((s) => s.trim()).filter(Boolean);
    if (!seat || !keyPath) {
      console.error("usage: seat-auth.mjs vouch --seat <name> [--hub <url>] [--app chillacks] [--key <path>] [--token-file <path>]");
      process.exit(2);
    }
    let voucherToken = "";
    if (tokenFile) {
      voucherToken = fs.readFileSync(tokenFile, "utf8").trim();
    } else if (process.env.PAIRING_VOUCHER_TOKEN) {
      voucherToken = process.env.PAIRING_VOUCHER_TOKEN.trim();
    } else if (process.env.CHILLACKS_TOKEN) {
      voucherToken = process.env.CHILLACKS_TOKEN.trim();
    } else {
      const archive = process.env.CHILLACKS_ARCHIVE || path.join(os.homedir(), ".stewards", "chillacks");
      const tf = process.env.CHILLACKS_TOKENS || path.join(archive, "tokens.json");
      try {
        const d = JSON.parse(fs.readFileSync(tf, "utf8"));
        const v = d[seat];
        voucherToken = typeof v === "string" ? v : v?.token || "";
      } catch {}
    }
    if (!voucherToken) {
      console.error(`seat-auth vouch: no voucher token found for "${seat}"`);
      process.exit(2);
    }
    const client = createSeatAuthClient({ baseUrl: hub, app, seatName: seat, keyFile: keyPath });
    const res = await client.vouchEnroll({ voucherToken, scopes });
    console.log(JSON.stringify({
      ok: true,
      seat,
      app,
      device_id: res.deviceId,
      fingerprint: res.fingerprint,
      session_expires_at: new Date(res.expiresAt).toISOString(),
      key_file: keyPath,
      meta_file: res.metaPath,
    }, null, 2));
    return;
  }

  if (cmd === "verify") {
    const hub = argValue(argv, "--hub", process.env.CHILLACKS_HUB || "http://127.0.0.1:8790");
    const app = argValue(argv, "--app", "chillacks");
    const seat = argValue(argv, "--seat", process.env.CHILLACKS_AGENT || "");
    const keyPath = argValue(argv, "--key", process.env.CHILLACKS_KEY_FILE || (seat ? defaultSeatKeyPath(seat) : ""));
    const deviceId = argValue(argv, "--device", argValue(argv, "--device-id", process.env.CHILLACKS_DEVICE_ID || ""));
    if (!seat || !keyPath) {
      console.error("usage: seat-auth.mjs verify --seat <name> [--hub <url>] [--app chillacks] [--key <path>] [--device <id>]");
      process.exit(2);
    }
    const client = createSeatAuthClient({
      baseUrl: hub,
      app,
      seatName: seat,
      keyFile: keyPath,
      deviceId: deviceId || null,
    });
    const auth = await client.authenticate();
    const whoRes = await client.fetchWithAuth("/v1/whoami");
    const who = await whoRes.json();
    console.log(JSON.stringify({
      ok: whoRes.ok,
      device_id: auth.deviceId,
      fingerprint: client.getFingerprint(),
      session_expires_at: new Date(auth.expiresAt).toISOString(),
      whoami: who,
    }, null, 2));
    if (!whoRes.ok) process.exit(1);
    return;
  }

  if (cmd === "auth-header") {
    const hub = argValue(argv, "--hub", process.env.CHILLACKS_HUB || "http://127.0.0.1:8790");
    const seat = argValue(argv, "--seat", process.env.CHILLACKS_AGENT || "");
    const keyPath = argValue(argv, "--key", process.env.CHILLACKS_KEY_FILE || "");
    const archiveDir = argValue(argv, "--archive", process.env.CHILLACKS_ARCHIVE || "");
    const tokensPath = argValue(argv, "--tokens", process.env.CHILLACKS_TOKENS || "");
    const tokenFile = argValue(argv, "--token-file", process.env.CHILLACKS_TOKEN_FILE || "");
    const deviceId = argValue(argv, "--device", argValue(argv, "--device-id", process.env.CHILLACKS_DEVICE_ID || ""));
    if (!seat) {
      console.error("usage: seat-auth.mjs auth-header --seat <name> [--hub <url>] [--key <path>] [--archive <dir>] [--tokens <path>] [--token-file <path>]");
      process.exit(2);
    }
    const auth = createChillacksClientAuth({
      hub,
      seat,
      keyFile: keyPath || null,
      archiveDir: archiveDir || undefined,
      tokensFile: tokensPath || null,
      tokenFile: tokenFile || null,
      deviceId: deviceId || null,
      log: (m) => console.error(m),
    });
    const headers = await auth.getHeaders();
    const actualMode = headers.authorization ? "pairing" : headers["x-chillacks-token"] ? "legacy" : "none";
    const expiresAt = actualMode === "pairing" ? (auth.client?.getSessionState()?.expiresAt || null) : null;
    // Printed strictly to stdout for a parent bridge to capture in memory; never logged by seat-auth.
    console.log(JSON.stringify({ mode: actualMode, headers, expires_at: expiresAt }));
    return;
  }

  console.error("usage: seat-auth.mjs keygen | vouch | verify | auth-header [options]");
  process.exit(2);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli(process.argv.slice(2)).catch((err) => {
    if (err instanceof SeatKeyRefusedError) {
      console.error(`[seat-auth] key refused (${err.code}): ${err.message}`);
      process.exit(5);
    }
    console.error(`[seat-auth] ${err?.message || err}`);
    process.exit(1);
  });
}
