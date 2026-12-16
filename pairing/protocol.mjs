import {
  PRIVILEGED_SCOPES,
  ValidationError,
  assertHex64,
  buildAuthMessage,
  buildPopMessage,
  buildRotateMessage,
  constantTimeEqualText,
  deriveComparisonCode,
  hasPrivilegedScopes,
  hashSessionToken,
  hashVoucherToken,
  normalizeComparisonCode,
  normalizeRequestFields,
  parsePublicKey,
  publicKeyFingerprint,
  randomHex,
  randomToken,
  verifyBytes,
  verifyCommitment,
} from './crypto.mjs';
import { PairingStore } from './store.mjs';

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export const DEFAULT_CONFIG = Object.freeze({
  app: null, // Optional: lock server instance to a single app name
  allowedApps: null, // Optional array of permitted app names when running multi-app (prevents fake-app churn)
  revealTtlMs: 30_000,
  requestTtlMs: 300_000,
  maxBadCodeAttempts: 3,
  maxBadVoucherAttempts: 3, // 3 wrong vouchers kill the pending seat request (re-check gap #1)
  maxPendingRequests: 10,
  maxPendingPerClient: 2, // Per-client pending cap prevents two hosts flooding the queue (review M7)
  initRateLimit: { limit: 5, windowMs: 60_000 },
  abortedPerAppLimit: { limit: 10, windowMs: 15 * 60_000 }, // Per-app cap on killed/expired attempts across all addresses
  vouchRateLimit: { limit: 5, windowMs: 60_000 }, // Rate-limit /v1/pair/vouch per client (re-check gap #1)
  challengeRateLimit: { limit: 20, windowMs: 60_000 },
  maxLimiterKeys: 10_000, // Bound in-memory rate-limiter bucket count
  finishedRequestRetentionMs: 3_600_000, // Keep killed/expired/finished attempts visible to approvers for 1 h, then prune
  maxFinishedRequests: 500,
  maxFinishedRequestsPerApp: 50,
  challengeTtlMs: 60_000,
  sessionTtlMs: 900_000, // Default API/mobile session lifetime (15 min)
  seatSessionTtlMs: 900_000, // Seat session lifetime: 15 min (Ruling 3, review M5)
  browserSessionTtlMs: 86_400_000, // Browser session lifetime: 24 h (Ruling 3, review M5)
  maxSessionTtlMs: 86_400_000, // 24 h ceiling honoring Ruling 3 (review M5)
  projectionMaxAgeMs: 300_000, // 5 min stale-warning threshold (T273 2026-12-07 ruling: age alone never refuses)
  failClosedOnStaleProjection: false, // explicit opt-in only; default keeps active devices working while projector/DB is down
  requireProjection: false, // Set true in projected deployments to fail closed if projection metadata is absent
});

export class ProtocolError extends Error {
  constructor(status, code, message, extra = undefined) {
    super(message);
    this.name = 'ProtocolError';
    this.status = status;
    this.code = code;
    if (extra !== undefined) this.extra = extra;
  }
}

class SlidingWindowLimiter {
  constructor({ limit, windowMs, maxKeys = 10_000 }) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
    /** @type {Map<string, number[]>} */
    this.buckets = new Map();
  }

  _prune(nowMs) {
    if (this.buckets.size < this.maxKeys) return;
    const cutoff = nowMs - this.windowMs;
    for (const [k, list] of this.buckets.entries()) {
      const kept = list.filter((ts) => ts > cutoff);
      if (kept.length === 0) {
        this.buckets.delete(k);
      } else {
        this.buckets.set(k, kept);
      }
    }
    // If still at capacity under high-cardinality spam, evict oldest keys.
    while (this.buckets.size >= this.maxKeys) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }
  }

  _kept(key, nowMs) {
    const cutoff = nowMs - this.windowMs;
    const prev = this.buckets.get(key);
    if (!prev) return [];
    const kept = prev.filter((ts) => ts > cutoff);
    if (kept.length === 0) {
      this.buckets.delete(key);
    } else if (kept.length !== prev.length) {
      this.buckets.set(key, kept);
    }
    return kept;
  }

  count(key, nowMs) {
    return this._kept(key, nowMs).length;
  }

  retryAfterMs(key, nowMs) {
    const kept = this._kept(key, nowMs);
    if (kept.length === 0) return 0;
    return Math.max(0, kept[0] + this.windowMs - nowMs);
  }

  record(key, nowMs) {
    this._prune(nowMs);
    const kept = this._kept(key, nowMs);
    kept.push(nowMs);
    this.buckets.set(key, kept);
    return kept.length;
  }

  reset(key) {
    return this.buckets.delete(key);
  }

  clear() {
    this.buckets.clear();
  }

  check(key, nowMs) {
    const kept = this._kept(key, nowMs);
    if (kept.length >= this.limit) {
      return false;
    }
    this._prune(nowMs);
    kept.push(nowMs);
    this.buckets.set(key, kept);
    return true;
  }
}

export class PairingEngine {
  constructor(options = {}) {
    this.config = {
      ...DEFAULT_CONFIG,
      ...options,
      initRateLimit: { ...DEFAULT_CONFIG.initRateLimit, ...(options.initRateLimit || {}) },
      abortedPerAppLimit: {
        ...DEFAULT_CONFIG.abortedPerAppLimit,
        ...(options.abortedPerAppLimit || {}),
      },
      vouchRateLimit: { ...DEFAULT_CONFIG.vouchRateLimit, ...(options.vouchRateLimit || {}) },
      challengeRateLimit: {
        ...DEFAULT_CONFIG.challengeRateLimit,
        ...(options.challengeRateLimit || {}),
      },
    };
    for (const field of ['sessionTtlMs', 'seatSessionTtlMs', 'browserSessionTtlMs']) {
      const val = this.config[field];
      if (!Number.isFinite(val) || val <= 0 || val > this.config.maxSessionTtlMs) {
        throw new ProtocolError(
          500,
          'invalid_config',
          `${field} must be between 1 and ${this.config.maxSessionTtlMs}`,
        );
      }
    }
    this.store = options.store || new PairingStore();
    this.now = options.now || (() => Date.now());
    this.verifyVoucher = typeof options.verifyVoucher === 'function' ? options.verifyVoucher : null;
    this.onSeatKeyRotated =
      typeof options.onSeatKeyRotated === 'function' ? options.onSeatKeyRotated : null;
    this.onProjectionStaleChange =
      typeof options.onProjectionStaleChange === 'function' ? options.onProjectionStaleChange : null;
    this._projectionWasStale = false;
    this.initLimiter = new SlidingWindowLimiter({
      ...this.config.initRateLimit,
      maxKeys: this.config.maxLimiterKeys,
    });
    this.abortedPerAppLimiter = new SlidingWindowLimiter({
      ...this.config.abortedPerAppLimit,
      maxKeys: this.config.maxLimiterKeys,
    });
    this.vouchLimiter = new SlidingWindowLimiter({
      ...this.config.vouchRateLimit,
      maxKeys: this.config.maxLimiterKeys,
    });
    this.challengeLimiter = new SlidingWindowLimiter({
      ...this.config.challengeRateLimit,
      maxKeys: this.config.maxLimiterKeys,
    });
  }

  _normalizeClientKey(clientKey) {
    const raw = typeof clientKey === 'string' && clientKey.length > 0 ? clientKey : 'local';
    return raw.slice(0, 128);
  }

  _assertValidDeviceId(deviceId) {
    if (typeof deviceId !== 'string' || !DEVICE_ID_RE.test(deviceId)) {
      throw new ProtocolError(400, 'invalid_request', 'device_id must be 1 to 128 safe identifier characters');
    }
  }

  _assertPubkeyAvailable(app, pubkey) {
    // Per A197 ("Per-app; house-wide for lost"): a key retired or revoked for this app
    // or house-wide is permanently blocked here, while a per-app revoke on another app
    // does not block enrollment in this app.
    if (this.store.isPubkeyRetired(app, pubkey) || this.store.findRevokedDeviceByPubkey(app, pubkey)) {
      throw new ProtocolError(
        403,
        'pubkey_revoked',
        'This public key was permanently retired or revoked and can never be enrolled again',
      );
    }
    const existing = this.store.findDeviceByPubkey(app, pubkey);
    if (existing) {
      if (existing.status === 'revoked') {
        throw new ProtocolError(
          403,
          'pubkey_revoked',
          'This public key was permanently revoked and can never be enrolled again',
        );
      }
      throw new ProtocolError(
        409,
        'pubkey_already_enrolled',
        'An active device is already registered with this public key',
      );
    }
  }

  _markAborted(req, status, reason, nowMs) {
    req.status = status;
    req.failure_reason = reason;
    req.ended_at = nowMs;
    if (status === 'killed') {
      req.kill_reason = reason;
    } else if (status === 'expired') {
      req.expired_at = nowMs;
    }
    this.store.saveRequest(req);
    this.abortedPerAppLimiter.record(req.req_fields.app, nowMs);
  }

  _audit(kind, fields = {}) {
    this.store.recordAudit({ at: this.now(), kind, ...fields });
  }

  isProjectionStale(nowMs = this.now()) {
    return this.store.isProjectionStale(nowMs, this.config.projectionMaxAgeMs);
  }

  /**
   * Requires a valid signed projection when `requireProjection` is true, failing
   * closed (`503 projection_stale`) only when no valid copy exists. Per Michael's
   * 2026-12-07 ruling (T273, A186 withdrawn), age alone never refuses active
   * devices unless `failClosedOnStaleProjection: true` is opted into explicitly;
   * stale/recovery transitions notify `onProjectionStaleChange` once.
   */
  _assertProjectionFresh(nowMs) {
    const meta = this.store.getProjectionMeta();
    if (!meta) {
      if (this.config.requireProjection) {
        throw new ProtocolError(
          503,
          'projection_stale',
          'Device roster projection is missing; failing closed until refreshed',
        );
      }
      return;
    }
    const expired = Number.isFinite(meta.expires_at) && nowMs >= meta.expires_at;
    const aged =
      this.config.projectionMaxAgeMs !== null &&
      (!Number.isFinite(meta.updated_at) || nowMs - meta.updated_at >= this.config.projectionMaxAgeMs);
    const stale = expired || aged;
    if (this.onProjectionStaleChange && stale !== this._projectionWasStale) {
      this._projectionWasStale = stale;
      try {
        this.onProjectionStaleChange({
          stale,
          version: meta.version,
          updated_at: meta.updated_at,
          expires_at: meta.expires_at,
          now: nowMs,
        });
      } catch {}
    }
    if (this.config.failClosedOnStaleProjection && stale) {
      throw new ProtocolError(
        503,
        'projection_stale',
        expired
          ? 'Device roster projection has expired; failing closed until refreshed'
          : 'Device roster projection is stale; failing closed until refreshed',
      );
    }
  }

  _expireRequestIfNeeded(req, nowMs) {
    if (req.status === 'awaiting_reveal' && (nowMs >= req.reveal_expires_at || nowMs >= req.expires_at)) {
      this._markAborted(req, 'expired', 'reveal_timeout', nowMs);
      this._audit('pair.expire', { request_id: req.request_id, app: req.req_fields.app, phase: 'awaiting_reveal' });
    } else if (req.status === 'pending_approval' && nowMs >= req.expires_at) {
      this._markAborted(req, 'expired', 'approval_timeout', nowMs);
      this._audit('pair.expire', { request_id: req.request_id, app: req.req_fields.app, phase: 'pending_approval' });
    }
    return req;
  }

  _sweepRequests(nowMs) {
    let activePending = 0;
    const perClient = new Map();
    const perApp = new Map();
    for (const req of this.store.listRequests()) {
      const updated = this._expireRequestIfNeeded(req, nowMs);
      if (updated.status === 'awaiting_reveal' || updated.status === 'pending_approval') {
        activePending += 1;
        const ck = updated.client_key || 'local';
        perClient.set(ck, (perClient.get(ck) || 0) + 1);
        const appName = updated.req_fields.app;
        perApp.set(appName, (perApp.get(appName) || 0) + 1);
      }
    }
    this.store.pruneFinishedRequests(nowMs, {
      retentionMs: this.config.finishedRequestRetentionMs,
      maxFinished: this.config.maxFinishedRequests,
      maxFinishedPerApp: this.config.maxFinishedRequestsPerApp,
    });
    return { activePending, perClient, perApp };
  }

  _wrapValidation(fn) {
    try {
      return fn();
    } catch (err) {
      if (err instanceof ValidationError) {
        throw new ProtocolError(err.status, err.code, err.message);
      }
      throw err;
    }
  }

  _actorIsHouseWide(actor) {
    if (!actor) return false;
    if (Array.isArray(actor.apps)) return actor.apps.includes('*');
    return actor.app === '*';
  }

  _actorCanManageApp(actor, targetApp) {
    if (!actor || typeof targetApp !== 'string' || !targetApp) return false;
    if (Array.isArray(actor.apps)) {
      return actor.apps.includes('*') || actor.apps.includes(targetApp);
    }
    if (typeof actor.app === 'string' && actor.app.length > 0) {
      return actor.app === '*' || actor.app === targetApp;
    }
    return false;
  }

  _requireAppAuthority(actor, targetApp) {
    if (!this._actorCanManageApp(actor, targetApp)) {
      throw new ProtocolError(
        403,
        'wrong_app_scope',
        `Actor "${actor?.actor_id || 'unknown'}" is not authorized for app "${targetApp}"`,
      );
    }
  }

  /** Step 1: Device commits to its public request fields and hidden randomness r_d. */
  initPairing(body, { clientKey = 'local' } = {}) {
    const t = this.now();
    const normClientKey = this._normalizeClientKey(clientKey);
    if (!this.initLimiter.check(normClientKey, t)) {
      throw new ProtocolError(429, 'rate_limited', 'Too many pairing requests; try again later');
    }

    const { activePending, perClient, perApp } = this._sweepRequests(t);
    if ((perClient.get(normClientKey) || 0) >= this.config.maxPendingPerClient) {
      throw new ProtocolError(
        429,
        'client_pending_limit',
        'Too many pending pairing requests from this client',
      );
    }
    if (activePending >= this.config.maxPendingRequests) {
      throw new ProtocolError(429, 'too_many_pending', 'Too many pending pairing requests');
    }

    const { reqFields, commitD } = this._wrapValidation(() => {
      const normalized = normalizeRequestFields(body);
      const commit = assertHex64(body?.commit_d, 'commit_d');
      return { reqFields: normalized, commitD: commit };
    });

    if (this.config.app && reqFields.app !== this.config.app) {
      throw new ProtocolError(
        400,
        'wrong_app',
        `This server handles app "${this.config.app}", not "${reqFields.app}"`,
      );
    }
    if (
      Array.isArray(this.config.allowedApps) &&
      !this.config.allowedApps.includes(reqFields.app)
    ) {
      throw new ProtocolError(
        400,
        'wrong_app',
        `App "${reqFields.app}" is not allowed on this server`,
      );
    }

    // Per-app cap on unapproved/aborted attempts across all source addresses (High #1).
    // Prevents an attacker from opening, scoring, and killing misses unseen across many IPs.
    // Deliberately returns NO extra timing/count fields in this unauthenticated 429 (round-2 Medium #1).
    const abortedCount = this.abortedPerAppLimiter.count(reqFields.app, t);
    const activeForApp = perApp.get(reqFields.app) || 0;
    if (
      abortedCount >= this.abortedPerAppLimiter.limit ||
      (abortedCount > 0 && abortedCount + activeForApp >= this.abortedPerAppLimiter.limit)
    ) {
      throw new ProtocolError(
        429,
        'app_aborted_limit',
        'Too many killed or expired pairing attempts for this app; try again later',
      );
    }

    this._assertPubkeyAvailable(reqFields.app, reqFields.pubkey);

    const request_id = `req_${randomHex(16)}`;
    const r_s = randomHex(32);
    const reveal_expires_at = t + this.config.revealTtlMs;
    const expires_at = t + this.config.requestTtlMs;

    const record = {
      request_id,
      req_fields: reqFields,
      client_key: normClientKey,
      fingerprint: publicKeyFingerprint(reqFields.pubkey),
      commit_d: commitD,
      r_s,
      r_d: null,
      comparison_code: null,
      comparison_code_formatted: null,
      status: 'awaiting_reveal',
      bad_attempts: 0,
      created_at: t,
      reveal_expires_at,
      expires_at,
      revealed_at: null,
      ended_at: null,
      device_id: null,
      kill_reason: null,
      failure_reason: null,
    };
    this.store.saveRequest(record);
    this._audit('pair.init', {
      request_id,
      app: reqFields.app,
      device_kind: reqFields.device_kind,
      device_name: reqFields.device_name,
      scopes: reqFields.scopes,
      alg: reqFields.alg,
      fingerprint: record.fingerprint,
    });

    return {
      request_id,
      r_s,
      reveal_expires_at,
      expires_at,
    };
  }

  /** Step 2: Device reveals r_d and proves possession of sk_D after learning r_s. */
  revealPairing(body) {
    const t = this.now();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ProtocolError(400, 'invalid_request', 'Request body must be a JSON object');
    }
    const { request_id, r_d, pop_sig } = body;
    if (typeof request_id !== 'string' || !request_id) {
      throw new ProtocolError(400, 'invalid_request', 'request_id is required');
    }
    const req = this.store.getRequest(request_id);
    if (!req) {
      throw new ProtocolError(404, 'request_not_found', 'Unknown pairing request');
    }

    this._expireRequestIfNeeded(req, t);
    if (req.status === 'expired') {
      throw new ProtocolError(410, 'request_expired', 'Pairing request has expired');
    }
    if (req.status !== 'awaiting_reveal') {
      throw new ProtocolError(
        409,
        'invalid_state',
        `Pairing request cannot be revealed from state "${req.status}"`,
      );
    }

    this._wrapValidation(() => assertHex64(r_d, 'r_d'));
    if (typeof pop_sig !== 'string' || pop_sig.length === 0) {
      throw new ProtocolError(400, 'invalid_request', 'pop_sig is required');
    }

    if (!verifyCommitment(req.req_fields, r_d, req.commit_d)) {
      this._markAborted(req, 'killed', 'commitment_mismatch', t);
      this._audit('pair.kill', { request_id, app: req.req_fields.app, reason: 'commitment_mismatch' });
      throw new ProtocolError(
        400,
        'commitment_mismatch',
        'Revealed r_d does not match commit_d for this request; request killed',
      );
    }

    const popMsg = buildPopMessage({
      request_id: req.request_id,
      commit_d: req.commit_d,
      r_d,
      r_s: req.r_s,
    });
    if (!verifyBytes(req.req_fields.alg, req.req_fields.pubkey, popMsg, pop_sig)) {
      this._markAborted(req, 'killed', 'invalid_pop', t);
      this._audit('pair.kill', { request_id, app: req.req_fields.app, reason: 'invalid_pop' });
      throw new ProtocolError(
        400,
        'invalid_pop',
        'Proof-of-possession signature verification failed; request killed',
      );
    }

    const sas = deriveComparisonCode(req.req_fields, r_d, req.r_s);
    req.r_d = r_d;
    req.comparison_code = sas.code;
    req.comparison_code_formatted = sas.formatted;
    req.status = 'pending_approval';
    req.revealed_at = t;
    this.store.saveRequest(req);
    this._audit('pair.reveal', {
      request_id,
      app: req.req_fields.app,
      device_kind: req.req_fields.device_kind,
      device_name: req.req_fields.device_name,
      fingerprint: req.fingerprint,
    });

    // Deliberately do NOT echo comparison_code back to the enrolling device;
    // the device derives it independently from its own req_fields, r_d, and r_s.
    return {
      request_id: req.request_id,
      status: req.status,
      expires_at: req.expires_at,
    };
  }

  /** Step 5 (public polling): returns status, device_id, and approved key fingerprint, zero secrets. */
  getPairingStatus(requestId) {
    const t = this.now();
    const req = this.store.getRequest(requestId);
    if (!req) {
      throw new ProtocolError(404, 'request_not_found', 'Unknown pairing request');
    }
    this._expireRequestIfNeeded(req, t);
    const res = {
      request_id: req.request_id,
      status: req.status,
      expires_at: req.expires_at,
    };
    if (req.status === 'approved') {
      res.device_id = req.device_id;
      res.fingerprint = req.fingerprint;
      res.alg = req.req_fields.alg;
    }
    return res;
  }

  /**
   * Trusted approver lists pending requests for the app(s) it is authorized to manage (review H3).
   *
   * Deliberately omits `comparison_code` (passkey-entry style, review M1): the human must
   * read the 6-digit code directly off the enrolling device's own screen and enter it on
   * POST /v1/pair/approve.
   */
  listPendingRequests(actor) {
    this._requireScope(actor, 'pair:approve');
    const t = this.now();
    this._assertProjectionFresh(t);
    this._sweepRequests(t);
    return this.store
      .listRequests()
      .filter(
        (r) =>
          r.status === 'pending_approval' &&
          this._actorCanManageApp(actor, r.req_fields.app),
      )
      .map((r) => ({
        request_id: r.request_id,
        app: r.req_fields.app,
        device_kind: r.req_fields.device_kind || 'human',
        device_name: r.req_fields.device_name,
        scopes: [...r.req_fields.scopes],
        has_privileged_scopes: hasPrivilegedScopes(r.req_fields.scopes),
        alg: r.req_fields.alg,
        pubkey: r.req_fields.pubkey,
        fingerprint: r.fingerprint,
        ...(r.req_fields.metadata ? { metadata: structuredClone(r.req_fields.metadata) } : {}),
        bad_attempts: r.bad_attempts,
        max_bad_attempts: this.config.maxBadCodeAttempts,
        created_at: r.created_at,
        expires_at: r.expires_at,
      }));
  }

  /**
   * Trusted approver inspects recent killed and expired attempts for its authorized app(s)
   * so grinding attempts (bad reveals, reveal/approval timeouts, 3-strike kills) are never
   * hidden from the approver (High #1).
   */
  listRecentAttempts(actor) {
    this._requireScope(actor, 'pair:approve');
    const t = this.now();
    this._assertProjectionFresh(t);
    this._sweepRequests(t);
    return this.store
      .listRequests()
      .filter(
        (r) =>
          (r.status === 'killed' || r.status === 'expired') &&
          this._actorCanManageApp(actor, r.req_fields.app),
      )
      .sort((a, b) => (b.ended_at || b.created_at) - (a.ended_at || a.created_at))
      .map((r) => ({
        request_id: r.request_id,
        app: r.req_fields.app,
        device_kind: r.req_fields.device_kind || 'human',
        device_name: r.req_fields.device_name,
        alg: r.req_fields.alg,
        fingerprint: r.fingerprint,
        scopes: [...r.req_fields.scopes],
        status: r.status,
        failure_reason: r.failure_reason || r.kill_reason || null,
        bad_attempts: r.bad_attempts,
        created_at: r.created_at,
        ended_at: r.ended_at || r.expired_at || null,
      }));
  }

  /**
   * Step 4: Trusted approver types the 6-digit comparison_code read off the enrolling
   * device's own screen and approves the request (review C1, H2, H3, M1).
   */
  approvePairing(body, actor) {
    this._requireScope(actor, 'pair:approve');
    const t = this.now();
    this._assertProjectionFresh(t);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ProtocolError(400, 'invalid_request', 'Request body must be a JSON object');
    }
    const { request_id, comparison_code, granted_scopes, confirm_privileged_scopes } = body;
    if (typeof request_id !== 'string' || !request_id) {
      throw new ProtocolError(400, 'invalid_request', 'request_id is required');
    }
    const req = this.store.getRequest(request_id);
    if (!req) {
      throw new ProtocolError(404, 'request_not_found', 'Unknown pairing request');
    }
    // Enforce app authority BEFORE checking code or mutating bad_attempts (review H3).
    this._requireAppAuthority(actor, req.req_fields.app);

    this._expireRequestIfNeeded(req, t);
    if (req.status === 'expired') {
      throw new ProtocolError(410, 'request_expired', 'Pairing request has expired');
    }
    if (req.status !== 'pending_approval') {
      throw new ProtocolError(
        409,
        'invalid_state',
        `Pairing request cannot be approved from state "${req.status}"`,
      );
    }

    const submitted = this._wrapValidation(() => normalizeComparisonCode(comparison_code));
    if (!constantTimeEqualText(submitted, req.comparison_code)) {
      req.bad_attempts += 1;
      if (req.bad_attempts >= this.config.maxBadCodeAttempts) {
        this._markAborted(req, 'killed', 'too_many_bad_codes', t);
        this._audit('pair.kill', {
          request_id,
          app: req.req_fields.app,
          actor_id: actor.actor_id,
          reason: 'too_many_bad_codes',
          bad_attempts: req.bad_attempts,
        });
        throw new ProtocolError(
          403,
          'request_killed',
          `Comparison code mismatch (${req.bad_attempts}/${this.config.maxBadCodeAttempts}); request permanently killed`,
        );
      }
      this.store.saveRequest(req);
      this._audit('pair.bad_code', {
        request_id,
        app: req.req_fields.app,
        actor_id: actor.actor_id,
        bad_attempts: req.bad_attempts,
      });
      throw new ProtocolError(403, 'wrong_code', 'Comparison code does not match', {
        attempts_remaining: this.config.maxBadCodeAttempts - req.bad_attempts,
      });
    }

    let finalScopes = [...req.req_fields.scopes];
    if (granted_scopes !== undefined) {
      if (!Array.isArray(granted_scopes) || granted_scopes.length === 0) {
        throw new ProtocolError(400, 'invalid_scopes', 'granted_scopes must be a non-empty array');
      }
      const requested = new Set(req.req_fields.scopes);
      const narrowed = new Set();
      for (const s of granted_scopes) {
        if (typeof s !== 'string' || !requested.has(s)) {
          throw new ProtocolError(
            400,
            'scope_escalation',
            `Cannot grant unrequested scope "${String(s)}"`,
          );
        }
        narrowed.add(s);
      }
      finalScopes = [...narrowed].sort();
    }

    const deviceKind = req.req_fields.device_kind || 'human';
    if (hasPrivilegedScopes(finalScopes)) {
      // Seats can never hold approver or revoker authority (review H2).
      if (deviceKind === 'seat') {
        throw new ProtocolError(
          403,
          'privileged_scope_forbidden_for_seat',
          `Seats cannot be granted privileged scopes (${PRIVILEGED_SCOPES.join(', ')})`,
        );
      }
      // Actor must itself hold every privileged scope being granted.
      for (const ps of PRIVILEGED_SCOPES) {
        if (finalScopes.includes(ps) && !actor.scopes.includes(ps)) {
          throw new ProtocolError(
            403,
            'forbidden',
            `Actor cannot grant privileged scope "${ps}" that it does not hold`,
          );
        }
      }
      // Granting approver/revoker power requires explicit confirmation from an existing approver (review H2).
      if (confirm_privileged_scopes !== true) {
        throw new ProtocolError(
          403,
          'privileged_scope_confirmation_required',
          'Granting pair:approve or devices:revoke requires explicit confirm_privileged_scopes: true',
        );
      }
    }

    this._assertPubkeyAvailable(req.req_fields.app, req.req_fields.pubkey);

    const device_id = `dev_${randomHex(12)}`;
    const device = {
      device_id,
      app: req.req_fields.app,
      device_kind: deviceKind,
      device_name: req.req_fields.device_name,
      alg: req.req_fields.alg,
      pubkey: req.req_fields.pubkey,
      fingerprint: req.fingerprint,
      scopes: finalScopes,
      ...(req.req_fields.metadata ? { metadata: structuredClone(req.req_fields.metadata) } : {}),
      status: 'active',
      approved_by: actor.actor_id,
      approved_at: t,
      revoked_at: null,
      revoked_by: null,
    };
    this.store.saveDevice(device);

    req.status = 'approved';
    req.device_id = device_id;
    req.approved_by = actor.actor_id;
    req.approved_at = t;
    req.ended_at = t;
    this.store.saveRequest(req);

    this._audit('pair.approve', {
      request_id,
      device_id,
      app: device.app,
      device_kind: deviceKind,
      device_name: device.device_name,
      scopes: finalScopes,
      actor_id: actor.actor_id,
    });

    return {
      ok: true,
      request_id,
      status: 'approved',
      device_id,
      device_kind: deviceKind,
      alg: device.alg,
      fingerprint: device.fingerprint,
      scopes: finalScopes,
    };
  }

  /**
   * Seat / headless-box enrollment vouched for by an existing credential (such as
   * the seat's existing chillacks or house.roster token) sent directly over pinned
   * TLS/mesh in the `Authorization: Voucher <token>` header (review C1, T272, High #2).
   *
   * Hardened invariants:
   * - Rate-limited per client and kills the request after `maxBadVoucherAttempts`.
   * - Requires `fingerprint` in the request body matching the enrolling public key.
   * - Single-use vouchers: consumed voucher hashes are persisted and rejected on replay.
   * - Refuses vouching when an active seat with the same `(app, device_name)` already exists.
   * - Permanently blocks revoked or retired public keys.
   * - Binds voucher `seat_name` strictly to `req_fields.device_name`.
   */
  vouchPairing(body, { voucherToken = '', clientKey = 'local' } = {}) {
    const t = this.now();
    const normClientKey = this._normalizeClientKey(clientKey);
    if (!this.vouchLimiter.check(normClientKey, t)) {
      throw new ProtocolError(429, 'rate_limited', 'Too many voucher attempts; try again later');
    }
    this._assertProjectionFresh(t);
    if (!this.verifyVoucher) {
      throw new ProtocolError(
        501,
        'voucher_not_configured',
        'Voucher enrollment is not configured on this server',
      );
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ProtocolError(400, 'invalid_request', 'Request body must be a JSON object');
    }
    const { request_id, granted_scopes, fingerprint } = body;
    // Voucher secrets travel strictly in the Authorization: Voucher header (never JSON body).
    const token = typeof voucherToken === 'string' ? voucherToken.trim() : '';
    if (typeof request_id !== 'string' || !request_id) {
      throw new ProtocolError(400, 'invalid_request', 'request_id is required');
    }
    if (!token) {
      throw new ProtocolError(
        401,
        'missing_voucher',
        'Existing seat/box credential must be sent in Authorization: Voucher header',
      );
    }
    const submittedFingerprint =
      typeof fingerprint === 'string' ? fingerprint.trim().toUpperCase() : '';
    if (!submittedFingerprint) {
      throw new ProtocolError(
        400,
        'missing_fingerprint',
        'fingerprint is required in the vouch request body to bind the voucher to the enrolling key',
      );
    }

    const req = this.store.getRequest(request_id);
    if (!req) {
      throw new ProtocolError(404, 'request_not_found', 'Unknown pairing request');
    }
    this._expireRequestIfNeeded(req, t);
    if (req.status === 'expired') {
      throw new ProtocolError(410, 'request_expired', 'Pairing request has expired');
    }
    if (req.status !== 'pending_approval') {
      throw new ProtocolError(
        409,
        'invalid_state',
        `Pairing request cannot be vouched from state "${req.status}"`,
      );
    }

    if ((req.req_fields.device_kind || 'human') !== 'seat') {
      throw new ProtocolError(
        403,
        'voucher_only_for_seats',
        'Voucher enrollment is permitted only for seat/box identities; human devices must compare codes on two screens',
      );
    }

    let finalScopes = [...req.req_fields.scopes];
    if (granted_scopes !== undefined) {
      if (!Array.isArray(granted_scopes) || granted_scopes.length === 0) {
        throw new ProtocolError(400, 'invalid_scopes', 'granted_scopes must be a non-empty array');
      }
      const requested = new Set(req.req_fields.scopes);
      const narrowed = new Set();
      for (const s of granted_scopes) {
        if (typeof s !== 'string' || !requested.has(s)) {
          throw new ProtocolError(400, 'scope_escalation', `Cannot grant unrequested scope "${String(s)}"`);
        }
        narrowed.add(s);
      }
      finalScopes = [...narrowed].sort();
    }

    if (hasPrivilegedScopes(finalScopes)) {
      throw new ProtocolError(
        403,
        'privileged_scope_forbidden_for_seat',
        `Seats cannot be granted privileged scopes (${PRIVILEGED_SCOPES.join(', ')})`,
      );
    }

    const voucher = this.verifyVoucher(token, structuredClone(req.req_fields));
    if (!voucher || typeof voucher !== 'object' || typeof voucher.vouched_by !== 'string' || !voucher.vouched_by) {
      req.bad_attempts += 1;
      if (req.bad_attempts >= this.config.maxBadVoucherAttempts) {
        this._markAborted(req, 'killed', 'too_many_bad_vouchers', t);
        this._audit('pair.kill', {
          request_id,
          app: req.req_fields.app,
          reason: 'too_many_bad_vouchers',
          bad_attempts: req.bad_attempts,
        });
        throw new ProtocolError(
          403,
          'request_killed',
          `Invalid voucher (${req.bad_attempts}/${this.config.maxBadVoucherAttempts}); request permanently killed`,
        );
      }
      this.store.saveRequest(req);
      this._audit('pair.vouch_fail', {
        request_id,
        app: req.req_fields.app,
        bad_attempts: req.bad_attempts,
      });
      throw new ProtocolError(401, 'invalid_voucher', 'Existing credential voucher was rejected', {
        attempts_remaining: this.config.maxBadVoucherAttempts - req.bad_attempts,
      });
    }

    // Single-use voucher enforcement (High #2): a consumed voucher cannot enroll a second key.
    const voucherHash = hashVoucherToken(token);
    if (this.store.isVoucherUsed(voucherHash)) {
      this._audit('pair.vouch_fail', {
        request_id,
        app: req.req_fields.app,
        reason: 'voucher_already_used',
      });
      throw new ProtocolError(
        409,
        'voucher_already_used',
        'This voucher credential has already been used to enroll a key',
      );
    }

    // Explicitly bind the voucher's seat identity to req_fields.device_name so Seat A's
    // voucher can never enroll a key under Seat B's name (re-check gap #2).
    const vouchedSeat =
      typeof voucher.seat_name === 'string' && voucher.seat_name.trim().length > 0
        ? voucher.seat_name.trim()
        : typeof voucher.device_name === 'string' && voucher.device_name.trim().length > 0
          ? voucher.device_name.trim()
          : '';
    if (!vouchedSeat || vouchedSeat !== req.req_fields.device_name) {
      this._audit('pair.vouch_fail', {
        request_id,
        app: req.req_fields.app,
        reason: 'voucher_seat_mismatch',
        requested_device_name: req.req_fields.device_name,
        vouched_seat: vouchedSeat || null,
      });
      throw new ProtocolError(
        403,
        'voucher_seat_mismatch',
        `Voucher seat identity "${vouchedSeat || '(unspecified)'}" does not match requested device_name "${req.req_fields.device_name}"`,
      );
    }

    if (voucher.app && voucher.app !== req.req_fields.app) {
      throw new ProtocolError(
        403,
        'voucher_app_mismatch',
        `Voucher is valid for app "${voucher.app}", not "${req.req_fields.app}"`,
      );
    }
    if (Array.isArray(voucher.allowed_scopes)) {
      const allowed = new Set(voucher.allowed_scopes);
      for (const s of finalScopes) {
        if (!allowed.has(s)) {
          throw new ProtocolError(
            403,
            'scope_escalation',
            `Voucher does not authorize scope "${s}"`,
          );
        }
      }
    }

    // Verify the vouch body explicitly names the enrolling public key's fingerprint (High #2).
    if (!constantTimeEqualText(submittedFingerprint, req.fingerprint)) {
      req.bad_attempts += 1;
      if (req.bad_attempts >= this.config.maxBadVoucherAttempts) {
        this._markAborted(req, 'killed', 'fingerprint_mismatch', t);
        this._audit('pair.kill', {
          request_id,
          app: req.req_fields.app,
          reason: 'fingerprint_mismatch',
          bad_attempts: req.bad_attempts,
        });
        throw new ProtocolError(
          403,
          'request_killed',
          'Key fingerprint mismatch reached maximum attempts; request permanently killed',
        );
      }
      this.store.saveRequest(req);
      this._audit('pair.vouch_fail', {
        request_id,
        app: req.req_fields.app,
        reason: 'fingerprint_mismatch',
        bad_attempts: req.bad_attempts,
      });
      throw new ProtocolError(
        403,
        'fingerprint_mismatch',
        'Submitted key fingerprint does not match the enrolling public key',
        { attempts_remaining: this.config.maxBadVoucherAttempts - req.bad_attempts },
      );
    }

    // Refuse vouching if an active seat with this name is already enrolled for this app (High #2).
    const activeSeat = this.store.findActiveSeatByName(req.req_fields.app, req.req_fields.device_name);
    if (activeSeat) {
      this._audit('pair.vouch_fail', {
        request_id,
        app: req.req_fields.app,
        reason: 'seat_already_enrolled',
        existing_device_id: activeSeat.device_id,
      });
      throw new ProtocolError(
        409,
        'seat_already_enrolled',
        `An active seat named "${req.req_fields.device_name}" is already enrolled; rotate or revoke the existing key first`,
      );
    }

    this._assertPubkeyAvailable(req.req_fields.app, req.req_fields.pubkey);

    const device_id = `dev_${randomHex(12)}`;
    const device = {
      device_id,
      app: req.req_fields.app,
      device_kind: 'seat',
      device_name: req.req_fields.device_name,
      alg: req.req_fields.alg,
      pubkey: req.req_fields.pubkey,
      fingerprint: req.fingerprint,
      scopes: finalScopes,
      ...(req.req_fields.metadata ? { metadata: structuredClone(req.req_fields.metadata) } : {}),
      status: 'active',
      approved_by: `voucher:${voucher.vouched_by}`,
      approved_at: t,
      revoked_at: null,
      revoked_by: null,
    };
    this.store.saveDevice(device);
    this.store.markVoucherUsed(voucherHash);

    req.status = 'approved';
    req.device_id = device_id;
    req.approved_by = device.approved_by;
    req.approved_at = t;
    req.ended_at = t;
    this.store.saveRequest(req);

    this._audit('pair.vouch_approve', {
      request_id,
      device_id,
      app: device.app,
      device_kind: 'seat',
      device_name: device.device_name,
      fingerprint: device.fingerprint,
      scopes: finalScopes,
      vouched_by: voucher.vouched_by,
    });

    return {
      ok: true,
      request_id,
      status: 'approved',
      device_id,
      device_kind: 'seat',
      alg: device.alg,
      fingerprint: device.fingerprint,
      scopes: finalScopes,
      vouched_by: voucher.vouched_by,
    };
  }

  /**
   * Local host console bootstrap for the first trusted approver (or break-glass recovery).
   * Never exposed over HTTP. Scoped to the target request's app (review H3) and supplies
   * explicit privileged-scope confirmation on the local console (review H2).
   */
  bootstrapApprove(body, { breakGlass = false } = {}) {
    const req = this.store.getRequest(body?.request_id);
    if (!req) {
      throw new ProtocolError(404, 'request_not_found', 'Unknown pairing request');
    }
    if (!breakGlass && this.store.hasActiveApprover(req.req_fields.app)) {
      throw new ProtocolError(
        409,
        'approver_exists',
        'An active approver already exists; approve from a trusted device or pass breakGlass explicitly on host console',
      );
    }
    const localActor = {
      actor_id: breakGlass ? 'local-break-glass' : 'local-bootstrap',
      app: req.req_fields.app,
      scopes: ['pair:approve', 'devices:revoke', 'devices:revoke_house', 'devices:read'],
    };
    return this.approvePairing({ ...body, confirm_privileged_scopes: true }, localActor);
  }

  /** Trusted approver explicitly denies a pending pairing request for its app (review H3). */
  denyPairing(body, actor) {
    this._requireScope(actor, 'pair:approve');
    const t = this.now();
    this._assertProjectionFresh(t);
    const request_id = body?.request_id;
    if (typeof request_id !== 'string' || !request_id) {
      throw new ProtocolError(400, 'invalid_request', 'request_id is required');
    }
    const req = this.store.getRequest(request_id);
    if (!req) {
      throw new ProtocolError(404, 'request_not_found', 'Unknown pairing request');
    }
    this._requireAppAuthority(actor, req.req_fields.app);
    this._expireRequestIfNeeded(req, t);
    if (req.status === 'expired') {
      throw new ProtocolError(410, 'request_expired', 'Pairing request has expired');
    }
    if (req.status !== 'pending_approval' && req.status !== 'awaiting_reveal') {
      throw new ProtocolError(
        409,
        'invalid_state',
        `Pairing request cannot be denied from state "${req.status}"`,
      );
    }
    req.status = 'denied';
    req.denied_by = actor.actor_id;
    req.denied_at = t;
    req.ended_at = t;
    this.store.saveRequest(req);
    this._audit('pair.deny', { request_id, app: req.req_fields.app, actor_id: actor.actor_id });
    return { ok: true, request_id, status: 'denied' };
  }

  _resetAbortedBucketsForActor(actor, app = null) {
    const resetApps = [];
    if (app) {
      this._requireAppAuthority(actor, app);
      this.abortedPerAppLimiter.reset(app);
      resetApps.push(app);
      return resetApps;
    }
    if (this.config.app) {
      this._requireAppAuthority(actor, this.config.app);
      this.abortedPerAppLimiter.reset(this.config.app);
      resetApps.push(this.config.app);
      return resetApps;
    }
    if (Array.isArray(actor.apps)) {
      if (actor.apps.includes('*')) {
        for (const k of [...this.abortedPerAppLimiter.buckets.keys()]) {
          this.abortedPerAppLimiter.reset(k);
          resetApps.push(k);
        }
      } else {
        for (const a of actor.apps) {
          this.abortedPerAppLimiter.reset(a);
          resetApps.push(a);
        }
      }
      return resetApps;
    }
    if (typeof actor.app === 'string' && actor.app.length > 0) {
      if (actor.app === '*') {
        for (const k of [...this.abortedPerAppLimiter.buckets.keys()]) {
          this.abortedPerAppLimiter.reset(k);
          resetApps.push(k);
        }
      } else {
        this.abortedPerAppLimiter.reset(actor.app);
        resetApps.push(actor.app);
      }
    }
    return resetApps;
  }

  /**
   * Trusted approver resets the per-app aborted-attempt lockout after inspecting
   * recent_aborted attempts so an attacker cannot deny pairing indefinitely (round-2 Medium #1).
   */
  resetAbortedLimit(actor, { app = null } = {}) {
    this._requireScope(actor, 'pair:approve');
    const t = this.now();
    this._assertProjectionFresh(t);
    const reset_apps = this._resetAbortedBucketsForActor(actor, app);
    this._audit('pair.aborted_limit_reset', {
      actor_id: actor.actor_id,
      apps: reset_apps,
    });
    return { ok: true, reset_apps };
  }

  /**
   * Authenticated operator recovery for a restarted roster sequence (round-3 Medium #2).
   * Requires both `pair:approve` and `devices:revoke` for the target app plus explicit
   * `confirm_version_reset: true`. Deliberately works even while the projection is stale.
   */
  resetProjectionVersion(actor, { app = null, confirm_version_reset = false } = {}) {
    this._requireScope(actor, 'pair:approve');
    this._requireScope(actor, 'devices:revoke');
    if (confirm_version_reset !== true) {
      throw new ProtocolError(
        400,
        'confirmation_required',
        'Resetting projection version requires explicit confirm_version_reset: true',
      );
    }
    const targetApp = app || this.config.app || (typeof actor.app === 'string' && actor.app !== '*' ? actor.app : null);
    if (!targetApp) {
      throw new ProtocolError(400, 'invalid_request', 'app is required when server is not locked to a single app');
    }
    this._requireAppAuthority(actor, targetApp);
    const previous_version = this.store.resetProjectionVersion(targetApp);
    this._audit('projection.version_reset', {
      actor_id: actor.actor_id,
      app: targetApp,
      previous_version,
    });
    return { ok: true, app: targetApp, previous_version };
  }

  /**
   * Trusted approver clears all open pending requests for its authorized app(s),
   * recovering immediately if a mesh peer flooded the pending queue (review M7).
   *
   * Deliberately does NOT reset the per-app aborted-attempt lockout (round-3 Medium #1):
   * clearing the queue and resetting the grinding lockout are separate explicit actions
   * so an attacker cannot provoke queue clears to bypass the per-app aborted cap.
   */
  clearPendingRequests(actor, { app = null } = {}) {
    this._requireScope(actor, 'pair:approve');
    const t = this.now();
    this._assertProjectionFresh(t);
    if (app) {
      this._requireAppAuthority(actor, app);
    }
    let cleared = 0;
    for (const req of this.store.listRequests()) {
      const updated = this._expireRequestIfNeeded(req, t);
      if (updated.status !== 'awaiting_reveal' && updated.status !== 'pending_approval') {
        continue;
      }
      if (app && updated.req_fields.app !== app) continue;
      if (!this._actorCanManageApp(actor, updated.req_fields.app)) continue;
      updated.status = 'denied';
      updated.denied_by = actor.actor_id;
      updated.denied_at = t;
      updated.ended_at = t;
      updated.deny_reason = 'queue_cleared';
      this.store.saveRequest(updated);
      cleared += 1;
    }
    this._audit('pair.clear_queue', {
      actor_id: actor.actor_id,
      app: app || actor.app || null,
      cleared,
    });
    return { ok: true, cleared };
  }

  /** Step 6: Issue a fresh, single-use authentication challenge bound to this verifier's app (review L4). */
  createAuthChallenge(body, { clientKey = 'local' } = {}) {
    const t = this.now();
    this._assertProjectionFresh(t);
    const device_id = body?.device_id;
    this._assertValidDeviceId(device_id);
    const normClientKey = this._normalizeClientKey(clientKey);
    if (!this.challengeLimiter.check(`${normClientKey}:${device_id}`, t)) {
      throw new ProtocolError(429, 'rate_limited', 'Too many auth challenges; try again later');
    }
    this.store.pruneExpired(t);

    const device = this.store.getDevice(device_id);
    if (!device) {
      throw new ProtocolError(401, 'unknown_device', 'Unknown device');
    }
    if (device.status !== 'active' || this.store.isEmergencyRevoked(device.app, device.device_id)) {
      throw new ProtocolError(403, 'device_revoked', 'Device has been revoked');
    }
    if (this.config.app && device.app !== this.config.app) {
      throw new ProtocolError(
        403,
        'wrong_app',
        `Device is registered for app "${device.app}", not "${this.config.app}"`,
      );
    }

    // Bind challenge to the verifier's own configured app when set (review L4).
    const targetApp = this.config.app || device.app;
    const challenge_id = `ch_${randomHex(16)}`;
    const nonce = randomHex(32);
    const expires_at = t + this.config.challengeTtlMs;
    this.store.saveChallenge({
      challenge_id,
      device_id,
      app: targetApp,
      nonce,
      created_at: t,
      expires_at,
    });
    return { challenge_id, nonce, app: targetApp, expires_at };
  }

  /** Step 7: Verify signature over single-use challenge and mint a session token (review M5, L4). */
  verifyAuthChallenge(body) {
    const t = this.now();
    this._assertProjectionFresh(t);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ProtocolError(400, 'invalid_request', 'Request body must be a JSON object');
    }
    const { device_id, challenge_id, signature, session_kind } = body;
    if (
      typeof device_id !== 'string' ||
      typeof challenge_id !== 'string' ||
      typeof signature !== 'string' ||
      !device_id ||
      !challenge_id ||
      !signature
    ) {
      throw new ProtocolError(
        400,
        'invalid_request',
        'device_id, challenge_id, and signature are required',
      );
    }

    // Consume BEFORE verification so a challenge can never be replayed even after failure.
    const ch = this.store.consumeChallenge(challenge_id);
    if (!ch) {
      throw new ProtocolError(
        401,
        'invalid_or_replayed_challenge',
        'Challenge is unknown or has already been used',
      );
    }
    if (ch.device_id !== device_id) {
      throw new ProtocolError(401, 'challenge_device_mismatch', 'Challenge does not belong to this device');
    }
    if (t >= ch.expires_at) {
      throw new ProtocolError(401, 'challenge_expired', 'Challenge has expired');
    }

    const device = this.store.getDevice(device_id);
    if (!device) {
      throw new ProtocolError(401, 'unknown_device', 'Unknown device');
    }
    if (device.status !== 'active' || this.store.isEmergencyRevoked(device.app, device.device_id)) {
      throw new ProtocolError(403, 'device_revoked', 'Device has been revoked');
    }
    if (this.config.app && device.app !== this.config.app) {
      throw new ProtocolError(
        403,
        'wrong_app',
        `Device is registered for app "${device.app}", not "${this.config.app}"`,
      );
    }

    // Always bind auth_msg to the verifier's own configured app name (review L4).
    const targetApp = this.config.app || ch.app || device.app;
    const authMsg = buildAuthMessage({
      app: targetApp,
      device_id,
      challenge_id,
      nonce: ch.nonce,
    });
    if (!verifyBytes(device.alg, device.pubkey, authMsg, signature)) {
      this._audit('auth.fail', { device_id, app: targetApp, challenge_id, reason: 'invalid_signature' });
      throw new ProtocolError(401, 'invalid_signature', 'Challenge signature verification failed');
    }

    // Per-kind session lifetimes (Ruling 3, review M5, Low #6):
    // seats always receive seatSessionTtlMs (15 min); only human devices explicitly
    // enrolled with metadata.client_type === 'browser' receive browserSessionTtlMs (24 h).
    const deviceKind = device.device_kind || 'human';
    const isEnrolledBrowser = deviceKind === 'human' && device.metadata?.client_type === 'browser';
    let effectiveSessionKind = 'default';
    let ttlMs = this.config.sessionTtlMs;
    if (deviceKind === 'seat') {
      effectiveSessionKind = 'seat';
      ttlMs = this.config.seatSessionTtlMs;
    } else if (session_kind === 'browser' && isEnrolledBrowser) {
      effectiveSessionKind = 'browser';
      ttlMs = this.config.browserSessionTtlMs;
    }

    const session_token = randomToken(32);
    const session_hash = hashSessionToken(session_token);
    const expires_at = t + ttlMs;
    this.store.saveSession(session_hash, {
      device_id: device.device_id,
      device_kind: deviceKind,
      device_name: device.device_name,
      app: targetApp,
      scopes: [...device.scopes],
      session_kind: effectiveSessionKind,
      issued_at: t,
      expires_at,
    });
    this._audit('auth.ok', {
      device_id: device.device_id,
      device_kind: deviceKind,
      session_kind: effectiveSessionKind,
      app: targetApp,
      expires_at,
    });

    return {
      session_token,
      token_type: 'Bearer',
      device_id: device.device_id,
      device_kind: deviceKind,
      session_kind: effectiveSessionKind,
      scopes: [...device.scopes],
      expires_at,
    };
  }

  /** Step 8: Validate Bearer session token and re-verify device status + projection freshness (review M4). */
  authenticateSession(sessionToken) {
    const t = this.now();
    this._assertProjectionFresh(t);
    if (typeof sessionToken !== 'string' || sessionToken.length === 0) {
      throw new ProtocolError(401, 'missing_token', 'Authorization Bearer session token required');
    }
    const sessionHash = hashSessionToken(sessionToken);
    const session = this.store.getSession(sessionHash);
    if (!session) {
      throw new ProtocolError(401, 'invalid_session', 'Unknown or revoked session token');
    }
    if (t >= session.expires_at) {
      this.store.deleteSession(sessionHash);
      throw new ProtocolError(401, 'session_expired', 'Session token has expired');
    }
    const device = this.store.getDevice(session.device_id);
    if (!device || device.status !== 'active' || this.store.isEmergencyRevoked(device.app, device.device_id)) {
      this.store.deleteSession(sessionHash);
      throw new ProtocolError(403, 'device_revoked', 'Device has been revoked');
    }
    return {
      actor_id: device.device_id,
      device_id: device.device_id,
      device_kind: device.device_kind || 'human',
      device_name: device.device_name,
      app: device.app,
      scopes: [...device.scopes],
      session_kind: session.session_kind || 'default',
      expires_at: session.expires_at,
    };
  }

  /**
   * Issue a single-use key-rotation challenge for an active seat (review M6, L3).
   * Human devices, revoked seats, and servers without a mandatory `onSeatKeyRotated`
   * notification handler are rejected immediately.
   */
  createRotationChallenge(body, { clientKey = 'local' } = {}) {
    const t = this.now();
    this._assertProjectionFresh(t);
    if (typeof this.onSeatKeyRotated !== 'function') {
      throw new ProtocolError(
        501,
        'rotation_notice_not_configured',
        'Seat key rotation requires an onSeatKeyRotated notification handler (spec M6)',
      );
    }
    const device_id = body?.device_id;
    this._assertValidDeviceId(device_id);
    const normClientKey = this._normalizeClientKey(clientKey);
    if (!this.challengeLimiter.check(`rot:${normClientKey}:${device_id}`, t)) {
      throw new ProtocolError(429, 'rate_limited', 'Too many rotation challenges; try again later');
    }
    this.store.pruneExpired(t);

    const device = this.store.getDevice(device_id);
    if (!device) {
      throw new ProtocolError(401, 'unknown_device', 'Unknown device');
    }
    if (device.status !== 'active' || this.store.isEmergencyRevoked(device.app, device.device_id)) {
      throw new ProtocolError(403, 'device_revoked', 'Revoked devices can never rotate keys');
    }
    if (this.config.app && device.app !== this.config.app) {
      throw new ProtocolError(
        403,
        'wrong_app',
        `Device is registered for app "${device.app}", not "${this.config.app}"`,
      );
    }
    if ((device.device_kind || 'human') !== 'seat' || hasPrivilegedScopes(device.scopes)) {
      throw new ProtocolError(
        403,
        'human_self_rotation_forbidden',
        'Only non-privileged seats may self-rotate keys; human devices require Michael approval',
      );
    }

    const scope = this.config.app || 'roster';
    const challenge_id = `rot_${randomHex(16)}`;
    const nonce = randomHex(32);
    const expires_at = t + this.config.challengeTtlMs;
    this.store.saveRotationChallenge({
      challenge_id,
      device_id,
      scope,
      nonce,
      created_at: t,
      expires_at,
    });
    return { challenge_id, nonce, scope, expires_at };
  }

  /**
   * Complete seat key self-rotation: requires both `old_sig` (from current active key)
   * and `new_pop_sig` (from new key). Immediately retires the old key, purges all active
   * sessions/challenges, audits `device.rotate`, and notifies `onSeatKeyRotated` (mandatory,
   * spec M6) so Michael / the foreman sees every rotation (review M6, L3).
   */
  rotateSeatKey(body) {
    const t = this.now();
    this._assertProjectionFresh(t);
    if (typeof this.onSeatKeyRotated !== 'function') {
      throw new ProtocolError(
        501,
        'rotation_notice_not_configured',
        'Seat key rotation requires an onSeatKeyRotated notification handler (spec M6)',
      );
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ProtocolError(400, 'invalid_request', 'Request body must be a JSON object');
    }
    const { device_id, challenge_id, new_alg, new_pubkey, old_sig, new_pop_sig } = body;
    if (
      typeof device_id !== 'string' ||
      typeof challenge_id !== 'string' ||
      typeof new_alg !== 'string' ||
      typeof new_pubkey !== 'string' ||
      typeof old_sig !== 'string' ||
      typeof new_pop_sig !== 'string' ||
      !device_id ||
      !challenge_id ||
      !new_alg ||
      !new_pubkey ||
      !old_sig ||
      !new_pop_sig
    ) {
      throw new ProtocolError(
        400,
        'invalid_request',
        'device_id, challenge_id, new_alg, new_pubkey, old_sig, and new_pop_sig are required',
      );
    }

    const ch = this.store.consumeRotationChallenge(challenge_id);
    if (!ch) {
      throw new ProtocolError(
        401,
        'invalid_or_replayed_challenge',
        'Rotation challenge is unknown or has already been used',
      );
    }
    if (ch.device_id !== device_id) {
      throw new ProtocolError(401, 'challenge_device_mismatch', 'Rotation challenge does not belong to this device');
    }
    if (t >= ch.expires_at) {
      throw new ProtocolError(401, 'challenge_expired', 'Rotation challenge has expired');
    }

    const device = this.store.getDevice(device_id);
    if (!device) {
      throw new ProtocolError(401, 'unknown_device', 'Unknown device');
    }
    if (device.status !== 'active' || this.store.isEmergencyRevoked(device.app, device.device_id)) {
      throw new ProtocolError(403, 'device_revoked', 'Revoked devices can never rotate keys');
    }
    if (this.config.app && device.app !== this.config.app) {
      throw new ProtocolError(
        403,
        'wrong_app',
        `Device is registered for app "${device.app}", not "${this.config.app}"`,
      );
    }
    if ((device.device_kind || 'human') !== 'seat' || hasPrivilegedScopes(device.scopes)) {
      throw new ProtocolError(
        403,
        'human_self_rotation_forbidden',
        'Only non-privileged seats may self-rotate keys; human devices require Michael approval',
      );
    }

    this._wrapValidation(() => parsePublicKey(new_alg, new_pubkey));
    this._assertPubkeyAvailable(device.app, new_pubkey);

    const rotateMsg = buildRotateMessage({
      scope: ch.scope,
      device_id,
      challenge_id,
      nonce: ch.nonce,
      new_alg,
      new_pubkey,
    });
    if (!verifyBytes(device.alg, device.pubkey, rotateMsg, old_sig)) {
      this._audit('device.rotate_fail', { device_id, reason: 'invalid_old_signature' });
      throw new ProtocolError(401, 'invalid_old_signature', 'Current key signature verification failed');
    }
    if (!verifyBytes(new_alg, new_pubkey, rotateMsg, new_pop_sig)) {
      this._audit('device.rotate_fail', { device_id, reason: 'invalid_new_pop_signature' });
      throw new ProtocolError(401, 'invalid_new_pop_signature', 'New key proof-of-possession failed');
    }

    const old_pubkey = device.pubkey;
    const old_fingerprint = device.fingerprint;
    const new_fingerprint = publicKeyFingerprint(new_pubkey);
    device.alg = new_alg;
    device.pubkey = new_pubkey;
    device.fingerprint = new_fingerprint;
    device.rotated_at = t;
    this.store.saveDevice(device);
    this.store.markPubkeyRetired(device.app, old_pubkey);

    const sessions_purged = this.store.purgeSessionsForDevice(device_id);
    const challenges_purged = this.store.purgeChallengesForDevice(device_id);
    const event = {
      device_id,
      device_name: device.device_name,
      app: device.app,
      old_fingerprint,
      new_fingerprint,
      rotated_at: t,
      sessions_purged,
      challenges_purged,
    };
    this._audit('device.rotate', event);
    this.onSeatKeyRotated(structuredClone(event));

    return {
      ok: true,
      ...event,
    };
  }

  listDevices(actor, { app = null, includeRevoked = true } = {}) {
    if (!actor || !Array.isArray(actor.scopes)) {
      throw new ProtocolError(401, 'unauthenticated', 'Authentication required');
    }
    const canRead =
      actor.scopes.includes('devices:read') ||
      actor.scopes.includes('devices:revoke') ||
      actor.scopes.includes('pair:approve');
    if (!canRead) {
      throw new ProtocolError(403, 'forbidden', 'Missing devices:read scope');
    }
    const targetApp = app || this.config.app;
    if (targetApp) {
      this._requireAppAuthority(actor, targetApp);
    }
    return this.store
      .listDevices({ app: targetApp, includeRevoked })
      .filter((d) => this._actorCanManageApp(actor, d.app));
  }

  /**
   * Immediately revoke a device and purge sessions/challenges (review H3, ruling A197).
   * - `scope: "app"` (default): revokes ONLY this device_id for its app and retires
   *   `(app, pubkey)` for that app; other apps using the same key are unaffected.
   * - `scope: "house"` (lost/stolen device): requires `devices:revoke_house` scope
   *   (or house-wide `*` authority with `devices:revoke`), revokes EVERY enrollment
   *   sharing that public key across all apps, purges all sessions/challenges, and
   *   permanently retires the public key house-wide across all apps.
   * Deliberately does NOT block on a stale projection (round-2 Low #5): emergency revocation
   * must always succeed (while remote HTTP sessions are still gated by authenticateSession).
   */
  revokeDevice(deviceId, actor, { scope = 'app' } = {}) {
    if (!actor || !Array.isArray(actor.scopes)) {
      throw new ProtocolError(401, 'unauthenticated', 'Authentication required');
    }
    const revokeScope = scope === undefined ? 'app' : scope;
    if (revokeScope !== 'app' && revokeScope !== 'house') {
      throw new ProtocolError(400, 'invalid_request', 'Revocation scope must be "app" or "house"');
    }

    const t = this.now();
    if (revokeScope === 'house') {
      const canHouseRevoke =
        actor.scopes.includes('devices:revoke_house') ||
        (this._actorIsHouseWide(actor) && actor.scopes.includes('devices:revoke'));
      if (!canHouseRevoke) {
        throw new ProtocolError(
          403,
          'forbidden',
          'House-wide revocation requires devices:revoke_house scope or house-wide authority',
        );
      }
      const device = this.store.getDevice(deviceId);
      if (!device) {
        throw new ProtocolError(404, 'device_not_found', 'Unknown device');
      }
      const matching = device.pubkey ? this.store.listDevicesByPubkey(device.pubkey) : [device];
      if (!matching.some((d) => d.device_id === device.device_id)) {
        matching.push(device);
      }
      const alreadyHouseRevoked =
        device.status === 'revoked' &&
        device.revocation_scope === 'house' &&
        (!device.pubkey || this.store.isPubkeyRetired('*', device.pubkey)) &&
        matching.every((d) => d.status === 'revoked' && d.revocation_scope === 'house');
      if (alreadyHouseRevoked) {
        return {
          ok: true,
          device_id: deviceId,
          status: 'revoked',
          revocation_scope: 'house',
          already_revoked: true,
          revoked_device_ids: [],
          affected_apps: [],
          sessions_purged: 0,
          challenges_purged: 0,
        };
      }

      let sessions_purged = 0;
      let challenges_purged = 0;
      const revoked_device_ids = [];
      const affectedApps = new Set();
      for (const d of matching) {
        d.status = 'revoked';
        d.revocation_scope = 'house';
        d.revoked_at = t;
        d.revoked_by = actor.actor_id;
        this.store.saveDevice(d);
        sessions_purged += this.store.purgeSessionsForDevice(d.device_id);
        challenges_purged += this.store.purgeChallengesForDevice(d.device_id);
        revoked_device_ids.push(d.device_id);
        if (d.app) affectedApps.add(d.app);
      }
      if (device.pubkey) {
        this.store.markPubkeyRetired('*', device.pubkey);
      }
      const affected_apps = [...affectedApps].sort();
      this._audit('device.revoke', {
        device_id: deviceId,
        app: device.app,
        revocation_scope: 'house',
        revoked_device_ids,
        affected_apps,
        actor_id: actor.actor_id,
        sessions_purged,
        challenges_purged,
      });

      return {
        ok: true,
        device_id: deviceId,
        status: 'revoked',
        revocation_scope: 'house',
        revoked_device_ids,
        affected_apps,
        sessions_purged,
        challenges_purged,
      };
    }

    this._requireScope(actor, 'devices:revoke');
    const device = this.store.getDevice(deviceId);
    if (!device) {
      throw new ProtocolError(404, 'device_not_found', 'Unknown device');
    }
    this._requireAppAuthority(actor, device.app);
    if (device.status === 'revoked') {
      return {
        ok: true,
        device_id: deviceId,
        status: 'revoked',
        revocation_scope: device.revocation_scope || 'app',
        already_revoked: true,
        sessions_purged: 0,
        challenges_purged: 0,
      };
    }
    device.status = 'revoked';
    device.revocation_scope = 'app';
    device.revoked_at = t;
    device.revoked_by = actor.actor_id;
    this.store.saveDevice(device);

    const sessions_purged = this.store.purgeSessionsForDevice(deviceId);
    const challenges_purged = this.store.purgeChallengesForDevice(deviceId);
    this._audit('device.revoke', {
      device_id: deviceId,
      app: device.app,
      revocation_scope: 'app',
      actor_id: actor.actor_id,
      sessions_purged,
      challenges_purged,
    });

    return {
      ok: true,
      device_id: deviceId,
      status: 'revoked',
      revocation_scope: 'app',
      sessions_purged,
      challenges_purged,
    };
  }

  _requireScope(actor, scope) {
    if (!actor || !Array.isArray(actor.scopes)) {
      throw new ProtocolError(401, 'unauthenticated', 'Authentication required');
    }
    if (!actor.scopes.includes(scope)) {
      throw new ProtocolError(403, 'forbidden', `Missing required scope "${scope}"`);
    }
  }
}
