import fs from 'node:fs';
import path from 'node:path';
import { ValidationError, verifyProjectionEnvelope, verifyRevocationOverlayEnvelope } from './crypto.mjs';

function makeAppRetiredKey(app, pubkey) {
  return `${app}\0${pubkey}`;
}

function canonicalDeviceSetDigest(devices) {
  return JSON.stringify(
    [...devices]
      .filter((d) => d && d.device_id)
      .map((d) => ({
        device_id: d.device_id,
        device_kind: d.device_kind || null,
        device_name: d.device_name || null,
        alg: d.alg || null,
        pubkey: d.pubkey || null,
        status: d.status || null,
        revocation_scope: d.revocation_scope || null,
        scopes: Array.isArray(d.scopes) ? [...d.scopes].sort() : [],
      }))
      .sort((a, b) => a.device_id.localeCompare(b.device_id)),
  );
}

/**
 * Reference state store for devices, pending pairing requests, single-use auth challenges,
 * SHA-256-hashed sessions, consumed single-use voucher hashes, per-app and house-wide retired
 * public keys, and an append-only audit trail.
 *
 * Only durable public state (devices, projection metadata/versions, hashed consumed vouchers,
 * and retired public keys) is persisted when `persistPath` is provided; pending pairing
 * requests, challenges, and short-lived sessions remain ephemeral in memory. Audit events
 * stay in a bounded in-memory ring buffer (and optional append-only NDJSON `auditPath`) so
 * unauthenticated traffic never rewrites the durable state file.
 */
export class PairingStore {
  constructor({ persistPath = null, auditPath = null, maxAuditEntries = 5000 } = {}) {
    this.persistPath = persistPath;
    this.auditPath = auditPath;
    this.maxAuditEntries = maxAuditEntries;
    /** @type {Map<string, object>} device_id -> device record (public keys only, zero secrets) */
    this.devices = new Map();
    /** @type {Set<string>} SHA-256 hashes of consumed single-use voucher tokens */
    this.usedVouchers = new Set();
    /** @type {Set<string>} `${app}\0${pubkey}` entries permanently blocked for that app after per-app revoke, rotation, or roster removal (A197) */
    this.retiredPubkeys = new Set();
    /** @type {Set<string>} bare pubkeys permanently blocked across ALL apps after a house-wide revoke for a lost/stolen device (A197) */
    this.houseRetiredPubkeys = new Set();
    /** @type {Map<string, number>} app -> highest accepted signed projection version (anti-rollback) */
    this.projectionVersions = new Map();
    /** @type {Map<string, object>} app -> last valid signed projection envelope (for cold-start fallback, re-verified on load) */
    this.lastSignedProjections = new Map();
    /** @type {Map<string, number>} app -> highest accepted signed revocation overlay version (anti-rollback) */
    this.revocationOverlayVersions = new Map();
    /** @type {Map<string, object>} app -> last valid signed revocation overlay envelope (persisted across restarts) */
    this.lastSignedRevocationOverlays = new Map();
    /** @type {Map<string, Map<string, object>>} app -> (device_id -> overlay revoke record); always wins over devices.json */
    this.emergencyRevoked = new Map();
    /** @type {Map<string, object>} request_id -> pending/terminal pairing request */
    this.requests = new Map();
    /** @type {Map<string, object>} challenge_id -> single-use auth challenge */
    this.challenges = new Map();
    /** @type {Map<string, object>} challenge_id -> single-use seat rotation challenge */
    this.rotationChallenges = new Map();
    /** @type {Map<string, object>} session_hash -> short-lived session record */
    this.sessions = new Map();
    /** @type {Array<object>} bounded in-memory audit log */
    this.audit = [];
    /** @type {{ app?: string, version: number, updated_at: number, expires_at: number } | null} projection freshness (review M4) */
    this.projection = null;

    if (this.persistPath && fs.existsSync(this.persistPath)) {
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf8'));
      for (const dev of raw.devices || []) {
        this.devices.set(dev.device_id, structuredClone(dev));
        if (dev.status === 'revoked' && dev.pubkey) {
          if (dev.revocation_scope === 'house') {
            this.houseRetiredPubkeys.add(dev.pubkey);
          } else if (dev.app) {
            this.retiredPubkeys.add(makeAppRetiredKey(dev.app, dev.pubkey));
          }
        }
      }
      for (const vh of raw.used_vouchers || []) {
        if (typeof vh === 'string') this.usedVouchers.add(vh);
      }
      for (const rk of raw.retired_pubkeys || []) {
        if (typeof rk !== 'string' || rk.length === 0) continue;
        const idx = rk.indexOf('\0');
        if (idx > 0) {
          const appPart = rk.slice(0, idx);
          const keyPart = rk.slice(idx + 1);
          if (!keyPart) continue;
          if (appPart === '*') {
            this.houseRetiredPubkeys.add(keyPart);
          } else {
            this.retiredPubkeys.add(makeAppRetiredKey(appPart, keyPart));
          }
        } else {
          // Legacy flat bare pubkey entry from pre-A197 state files: fail safe as house-wide retired.
          this.houseRetiredPubkeys.add(rk);
        }
      }
      for (const hk of raw.house_retired_pubkeys || []) {
        if (typeof hk === 'string' && hk.length > 0) {
          this.houseRetiredPubkeys.add(hk);
        }
      }
      if (raw.projection_versions && typeof raw.projection_versions === 'object') {
        for (const [appName, ver] of Object.entries(raw.projection_versions)) {
          if (Number.isInteger(ver) && ver >= 0) {
            this.projectionVersions.set(appName, ver);
          }
        }
      }
      if (raw.last_signed_projections && typeof raw.last_signed_projections === 'object') {
        for (const [appName, env] of Object.entries(raw.last_signed_projections)) {
          if (env && typeof env === 'object' && !Array.isArray(env)) {
            this.lastSignedProjections.set(appName, structuredClone(env));
          }
        }
      }
      if (raw.revocation_overlay_versions && typeof raw.revocation_overlay_versions === 'object') {
        for (const [appName, ver] of Object.entries(raw.revocation_overlay_versions)) {
          if (Number.isInteger(ver) && ver >= 0) {
            this.revocationOverlayVersions.set(appName, ver);
          }
        }
      }
      if (raw.last_signed_revocation_overlays && typeof raw.last_signed_revocation_overlays === 'object') {
        for (const [appName, env] of Object.entries(raw.last_signed_revocation_overlays)) {
          if (env && typeof env === 'object' && !Array.isArray(env)) {
            this.lastSignedRevocationOverlays.set(appName, structuredClone(env));
          }
        }
      }
      if (raw.projection && typeof raw.projection === 'object') {
        this.projection = structuredClone(raw.projection);
      }
    }
  }

  setProjectionMeta({ app = null, version, updated_at, expires_at }) {
    this.projection = { ...(app ? { app } : {}), version, updated_at, expires_at };
    if (app && Number.isInteger(version) && version >= 0) {
      const prev = this.projectionVersions.get(app);
      if (prev === undefined || version > prev) {
        this.projectionVersions.set(app, version);
      }
    }
    this._persist();
  }

  getProjectionMeta() {
    return this.projection ? structuredClone(this.projection) : null;
  }

  /**
   * Returns true if a loaded projection has passed its expires_at or maxAgeMs.
   * Age alone does not refuse active devices (T273 2026-12-07 ruling); callers
   * use this to log stale/recovery transitions once.
   */
  isProjectionStale(now = Date.now(), maxAgeMs = 300_000) {
    const meta = this.projection;
    if (!meta) return false;
    if (Number.isFinite(meta.expires_at) && now >= meta.expires_at) return true;
    if (maxAgeMs !== null && Number.isFinite(meta.updated_at) && now - meta.updated_at >= maxAgeMs) {
      return true;
    }
    return false;
  }

  /**
   * Cold-start fallback: re-verifies the persisted last valid signed projection
   * envelope for `expectedApp` against `rosterPubkeyB64Url` (signature, app,
   * version). Fails closed (projection = null) if no valid signed copy exists.
   */
  restoreLastSignedProjection(
    rosterPubkeyB64Url,
    { expectedApp, now = Date.now(), allowVersionReset = false } = {},
  ) {
    const saved = expectedApp ? this.lastSignedProjections.get(expectedApp) : null;
    if (!saved) {
      this.projection = null;
      return {
        ok: false,
        code: 'projection_missing',
        message: 'No persisted signed projection available',
      };
    }
    try {
      const res = this.loadSignedProjection(saved, rosterPubkeyB64Url, {
        expectedApp,
        now,
        allowVersionReset,
      });
      return { ok: true, restored: true, ...res };
    } catch (err) {
      this.projection = null;
      return {
        ok: false,
        code: err?.code || 'projection_invalid',
        message: err?.message || String(err),
      };
    }
  }

  /**
   * Operator recovery: clear stored projection version counter for an app so a
   * rebuilt roster starting from version 1 can be loaded after explicit confirmation.
   */
  resetProjectionVersion(app) {
    const previous = this.projectionVersions.get(app) ?? null;
    this.projectionVersions.delete(app);
    this._persist();
    return previous;
  }

  /**
   * Verify and apply a signed house.roster projection envelope (spec Section 6.2).
   * Refuses invalid signature, wrong app, or older projection version (anti-rollback,
   * round-2 Medium #2). Age alone never refuses an otherwise valid signed projection
   * (T273 2026-12-07 ruling) unless `rejectExpired: true` is passed explicitly.
   * Re-delivering the same version is idempotent (round-3 Medium #2). Permanently
   * retires any previously active key that disappeared, rotated away, or became
   * revoked, and purges its active sessions and challenges.
   */
  loadSignedProjection(
    envelope,
    rosterPubkeyB64Url,
    { expectedApp = null, now = Date.now(), allowVersionReset = false, rejectExpired = false } = {},
  ) {
    const verified = verifyProjectionEnvelope(envelope, rosterPubkeyB64Url, {
      expectedApp,
      now,
      rejectExpired,
    });

    const prevVersion = this.projectionVersions.get(verified.app);
    if (!allowVersionReset && prevVersion !== undefined && verified.version < prevVersion) {
      throw new ValidationError(
        'projection_version_rollback',
        `Refusing older projection version ${verified.version} for app "${verified.app}" (current version is ${prevVersion})`,
        503,
      );
    }

    const hadProjection = Boolean(this.projection && (!this.projection.app || this.projection.app === verified.app));

    // Snapshot previous devices for this app so any active key that disappears,
    // rotates, or becomes revoked is permanently retired and its sessions purged.
    const previousDevices = [];
    for (const [id, dev] of this.devices.entries()) {
      if (dev.app === verified.app) {
        previousDevices.push(dev);
        this.devices.delete(id);
      }
    }
    const prevDigest = canonicalDeviceSetDigest(previousDevices);

    const activePubkeysInNew = new Set();
    const activeByIdInNew = new Map();
    const nextDevices = [];
    for (const dev of verified.devices) {
      if (dev && dev.device_id) {
        const copy = structuredClone(dev);
        this.devices.set(dev.device_id, copy);
        nextDevices.push(copy);
        if (dev.status === 'active' && dev.pubkey) {
          activePubkeysInNew.add(dev.pubkey);
          activeByIdInNew.set(dev.device_id, dev.pubkey);
        } else if (dev.status === 'revoked' && dev.pubkey) {
          this.retiredPubkeys.add(makeAppRetiredKey(verified.app, dev.pubkey));
          if (dev.revocation_scope === 'house') {
            this.houseRetiredPubkeys.add(dev.pubkey);
          }
        }
      }
    }
    const nextDigest = canonicalDeviceSetDigest(nextDevices);
    const changed = !hadProjection || prevDigest !== nextDigest;

    for (const prev of previousDevices) {
      if (prev.pubkey && !activePubkeysInNew.has(prev.pubkey)) {
        this.retiredPubkeys.add(makeAppRetiredKey(verified.app, prev.pubkey));
      }
      const nextPubkey = activeByIdInNew.get(prev.device_id);
      if (!nextPubkey || nextPubkey !== prev.pubkey) {
        this.purgeSessionsForDevice(prev.device_id);
        this.purgeChallengesForDevice(prev.device_id);
      }
    }

    // Emergency revocation overlay always wins over devices.json: ensure no sessions
    // or challenges survive for any device currently listed in the overlay.
    const activeOverlay = this.emergencyRevoked.get(verified.app);
    if (activeOverlay && activeOverlay.size > 0) {
      for (const revokedId of activeOverlay.keys()) {
        this.purgeSessionsForDevice(revokedId);
        this.purgeChallengesForDevice(revokedId);
      }
    }

    this.projectionVersions.set(verified.app, verified.version);
    this.lastSignedProjections.set(verified.app, structuredClone(envelope));
    this.projection = {
      app: verified.app,
      version: verified.version,
      updated_at: verified.generated_at,
      expires_at: verified.expires_at,
    };
    this._persist();
    return {
      app: verified.app,
      version: verified.version,
      count: verified.devices.length,
      stale: verified.stale,
      changed,
      generated_at: verified.generated_at,
      expires_at: verified.expires_at,
    };
  }

  isEmergencyRevoked(app, deviceId) {
    if (!app || !deviceId) return false;
    return Boolean(this.emergencyRevoked.get(app)?.has(deviceId));
  }

  listEmergencyRevoked(app) {
    const m = this.emergencyRevoked.get(app);
    return m ? [...m.values()].map((e) => structuredClone(e)) : [];
  }

  /**
   * Verifies and applies a signed emergency revocation overlay envelope.
   * Overlay entries always win over devices.json until removed by an explicit
   * newer signed overlay (emergency-restore). Enforces domain separation,
   * signature verification, expectedApp, and monotonic version anti-rollback.
   */
  loadSignedRevocationOverlay(
    envelope,
    rosterPubkeyB64Url,
    { expectedApp = null, allowVersionReset = false } = {},
  ) {
    const verified = verifyRevocationOverlayEnvelope(envelope, rosterPubkeyB64Url, { expectedApp });
    const prevVersion = this.revocationOverlayVersions.get(verified.app);
    if (!allowVersionReset && prevVersion !== undefined && verified.version < prevVersion) {
      throw new ValidationError(
        'overlay_version_rollback',
        `Refusing older revocation overlay version ${verified.version} for app "${verified.app}" (current version is ${prevVersion})`,
        503,
      );
    }

    const prevMap = this.emergencyRevoked.get(verified.app) || new Map();
    const nextMap = new Map();
    for (const entry of verified.revoked) {
      if (entry && typeof entry.device_id === 'string' && entry.device_id.trim()) {
        const id = entry.device_id.trim();
        nextMap.set(id, structuredClone(entry));
      }
    }

    const newlyRevokedIds = [];
    for (const id of nextMap.keys()) {
      if (!prevMap.has(id)) newlyRevokedIds.push(id);
      this.purgeSessionsForDevice(id);
      this.purgeChallengesForDevice(id);
    }
    const restoredIds = [];
    for (const id of prevMap.keys()) {
      if (!nextMap.has(id)) restoredIds.push(id);
    }
    const changed = newlyRevokedIds.length > 0 || restoredIds.length > 0;

    this.emergencyRevoked.set(verified.app, nextMap);
    this.revocationOverlayVersions.set(verified.app, verified.version);
    this.lastSignedRevocationOverlays.set(verified.app, structuredClone(envelope));
    this._persist();
    return {
      app: verified.app,
      version: verified.version,
      count: nextMap.size,
      newlyRevokedIds,
      restoredIds,
      changed,
    };
  }

  /**
   * Re-verifies and restores the persisted last good signed revocation overlay
   * for `expectedApp` across restarts (or when the on-disk file is missing/tampered).
   */
  restoreLastSignedRevocationOverlay(rosterPubkeyB64Url, { expectedApp } = {}) {
    const saved = expectedApp ? this.lastSignedRevocationOverlays.get(expectedApp) : null;
    if (!saved) {
      return { ok: false, code: 'overlay_missing', message: 'No persisted revocation overlay' };
    }
    try {
      const res = this.loadSignedRevocationOverlay(saved, rosterPubkeyB64Url, { expectedApp });
      return { ok: true, restored: true, ...res };
    } catch (err) {
      return {
        ok: false,
        code: err?.code || 'overlay_invalid',
        message: err?.message || String(err),
      };
    }
  }

  _persist() {
    if (!this.persistPath) return;
    const dir = path.dirname(this.persistPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.persistPath}.${process.pid}.${Date.now()}.tmp`;
    const payload = JSON.stringify(
      {
        v: 1,
        ...(this.projection ? { projection: this.projection } : {}),
        ...(this.projectionVersions.size > 0
          ? { projection_versions: Object.fromEntries(this.projectionVersions.entries()) }
          : {}),
        ...(this.lastSignedProjections.size > 0
          ? { last_signed_projections: Object.fromEntries(this.lastSignedProjections.entries()) }
          : {}),
        ...(this.revocationOverlayVersions.size > 0
          ? { revocation_overlay_versions: Object.fromEntries(this.revocationOverlayVersions.entries()) }
          : {}),
        ...(this.lastSignedRevocationOverlays.size > 0
          ? { last_signed_revocation_overlays: Object.fromEntries(this.lastSignedRevocationOverlays.entries()) }
          : {}),
        devices: [...this.devices.values()],
        used_vouchers: [...this.usedVouchers],
        retired_pubkeys: [...this.retiredPubkeys],
        ...(this.houseRetiredPubkeys.size > 0
          ? { house_retired_pubkeys: [...this.houseRetiredPubkeys] }
          : {}),
      },
      null,
      2,
    );
    // Note (review L5): POSIX mode 0600 is ignored on Windows; this file holds
    // public keys and hashed metadata only (zero secrets). Private keys use OS
    // keystore or Windows icacls per spec Section 6.1.
    fs.writeFileSync(tmp, payload + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.persistPath);
  }

  recordAudit(event) {
    const copy = structuredClone(event);
    this.audit.push(copy);
    if (this.audit.length > this.maxAuditEntries) {
      this.audit.splice(0, this.audit.length - this.maxAuditEntries);
    }
    // Append-only NDJSON audit file when explicitly configured; never rewrites state.json.
    if (this.auditPath) {
      fs.mkdirSync(path.dirname(this.auditPath), { recursive: true });
      fs.appendFileSync(this.auditPath, JSON.stringify(copy) + '\n', { mode: 0o600 });
    }
  }

  saveDevice(device) {
    this.devices.set(device.device_id, structuredClone(device));
    if (device.status === 'revoked' && device.pubkey) {
      if (device.revocation_scope === 'house') {
        this.houseRetiredPubkeys.add(device.pubkey);
      } else if (device.app) {
        this.retiredPubkeys.add(makeAppRetiredKey(device.app, device.pubkey));
      }
    }
    this._persist();
  }

  getDevice(deviceId) {
    const d = this.devices.get(deviceId);
    return d ? structuredClone(d) : null;
  }

  findDeviceByPubkey(app, pubkey) {
    for (const d of this.devices.values()) {
      if (d.app === app && d.pubkey === pubkey) {
        return structuredClone(d);
      }
    }
    return null;
  }

  listDevicesByPubkey(pubkey) {
    const out = [];
    for (const d of this.devices.values()) {
      if (d.pubkey === pubkey) {
        out.push(structuredClone(d));
      }
    }
    return out;
  }

  findRevokedDeviceByPubkey(app, pubkey) {
    for (const d of this.devices.values()) {
      if (d.pubkey === pubkey && d.status === 'revoked' && (d.revocation_scope === 'house' || d.app === app)) {
        return structuredClone(d);
      }
    }
    return null;
  }

  findActiveDeviceByPubkey(app, pubkey) {
    for (const d of this.devices.values()) {
      if (d.app === app && d.pubkey === pubkey && d.status === 'active') {
        return structuredClone(d);
      }
    }
    return null;
  }

  findActiveSeatByName(app, deviceName) {
    for (const d of this.devices.values()) {
      if (
        d.app === app &&
        d.device_kind === 'seat' &&
        d.device_name === deviceName &&
        d.status === 'active'
      ) {
        return structuredClone(d);
      }
    }
    return null;
  }

  markPubkeyRetired(app, pubkey) {
    if (typeof pubkey !== 'string' || pubkey.length === 0) return;
    if (app === '*') {
      this.houseRetiredPubkeys.add(pubkey);
    } else if (typeof app === 'string' && app.length > 0) {
      this.retiredPubkeys.add(makeAppRetiredKey(app, pubkey));
    } else {
      return;
    }
    this._persist();
  }

  isPubkeyRetired(app, pubkey) {
    if (typeof pubkey !== 'string' || pubkey.length === 0) return false;
    if (this.houseRetiredPubkeys.has(pubkey)) return true;
    if (app === '*') return false;
    return typeof app === 'string' && app.length > 0 && this.retiredPubkeys.has(makeAppRetiredKey(app, pubkey));
  }

  markVoucherUsed(voucherHash) {
    this.usedVouchers.add(voucherHash);
    this._persist();
  }

  isVoucherUsed(voucherHash) {
    return this.usedVouchers.has(voucherHash);
  }

  listDevices({ app = null, includeRevoked = true } = {}) {
    const out = [];
    for (const d of this.devices.values()) {
      if (app && d.app !== app) continue;
      if (!includeRevoked && d.status !== 'active') continue;
      out.push(structuredClone(d));
    }
    return out;
  }

  hasActiveApprover(app) {
    for (const d of this.devices.values()) {
      if (d.app === app && d.status === 'active' && d.scopes.includes('pair:approve')) {
        return true;
      }
    }
    return false;
  }

  saveRequest(req) {
    this.requests.set(req.request_id, structuredClone(req));
  }

  getRequest(requestId) {
    const r = this.requests.get(requestId);
    return r ? structuredClone(r) : null;
  }

  listRequests() {
    return [...this.requests.values()].map((r) => structuredClone(r));
  }

  saveChallenge(ch) {
    this.challenges.set(ch.challenge_id, structuredClone(ch));
  }

  /** Atomically fetch and remove a challenge so it can never be replayed. */
  consumeChallenge(challengeId) {
    const ch = this.challenges.get(challengeId);
    if (!ch) return null;
    this.challenges.delete(challengeId);
    return structuredClone(ch);
  }

  purgeChallengesForDevice(deviceId) {
    let removed = 0;
    for (const [id, ch] of this.challenges.entries()) {
      if (ch.device_id === deviceId) {
        this.challenges.delete(id);
        removed += 1;
      }
    }
    for (const [id, ch] of this.rotationChallenges.entries()) {
      if (ch.device_id === deviceId) {
        this.rotationChallenges.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  saveRotationChallenge(ch) {
    this.rotationChallenges.set(ch.challenge_id, structuredClone(ch));
  }

  consumeRotationChallenge(challengeId) {
    const ch = this.rotationChallenges.get(challengeId);
    if (!ch) return null;
    this.rotationChallenges.delete(challengeId);
    return structuredClone(ch);
  }

  saveSession(sessionHash, session) {
    this.sessions.set(sessionHash, structuredClone(session));
  }

  getSession(sessionHash) {
    const s = this.sessions.get(sessionHash);
    return s ? structuredClone(s) : null;
  }

  deleteSession(sessionHash) {
    return this.sessions.delete(sessionHash);
  }

  purgeSessionsForDevice(deviceId) {
    let removed = 0;
    for (const [hash, s] of this.sessions.entries()) {
      if (s.device_id === deviceId) {
        this.sessions.delete(hash);
        removed += 1;
      }
    }
    return removed;
  }

  pruneFinishedRequests(
    nowMs,
    { retentionMs = 3_600_000, maxFinished = 500, maxFinishedPerApp = 50 } = {},
  ) {
    const byApp = new Map();
    for (const [id, r] of this.requests.entries()) {
      if (r.status === 'awaiting_reveal' || r.status === 'pending_approval') continue;
      const endedAt = typeof r.ended_at === 'number' ? r.ended_at : r.expires_at;
      if (nowMs - endedAt > retentionMs) {
        this.requests.delete(id);
        continue;
      }
      const appName = r.req_fields?.app || '';
      const list = byApp.get(appName) || [];
      list.push([id, endedAt]);
      byApp.set(appName, list);
    }

    // Cap per app first so fake apps on a multi-app server cannot flush a real app's history.
    const surviving = [];
    for (const list of byApp.values()) {
      list.sort((a, b) => a[1] - b[1]);
      const drop = Math.max(0, list.length - maxFinishedPerApp);
      for (let i = 0; i < drop; i += 1) {
        this.requests.delete(list[i][0]);
      }
      for (let i = drop; i < list.length; i += 1) {
        surviving.push(list[i]);
      }
    }

    if (surviving.length > maxFinished) {
      surviving.sort((a, b) => a[1] - b[1]);
      const drop = surviving.length - maxFinished;
      for (let i = 0; i < drop; i += 1) {
        this.requests.delete(surviving[i][0]);
      }
    }
  }

  pruneExpired(nowMs) {
    for (const [id, ch] of this.challenges.entries()) {
      if (nowMs >= ch.expires_at) this.challenges.delete(id);
    }
    for (const [id, ch] of this.rotationChallenges.entries()) {
      if (nowMs >= ch.expires_at) this.rotationChallenges.delete(id);
    }
    for (const [hash, s] of this.sessions.entries()) {
      if (nowMs >= s.expires_at) this.sessions.delete(hash);
    }
  }
}
