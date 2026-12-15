import fs from 'node:fs';
import path from 'node:path';
import { ValidationError, verifyProjectionEnvelope } from './crypto.mjs';

function makeAppRetiredKey(app, pubkey) {
  return `${app}\0${pubkey}`;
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
   * Fails closed on invalid signature, wrong app, expired envelope, or older
   * projection version (anti-rollback, round-2 Medium #2). Re-delivering the same
   * version is idempotent (round-3 Medium #2). Permanently retires any previously
   * active key that disappeared, rotated away, or became revoked, and purges its
   * active sessions and challenges.
   */
  loadSignedProjection(
    envelope,
    rosterPubkeyB64Url,
    { expectedApp = null, now = Date.now(), allowVersionReset = false } = {},
  ) {
    const verified = verifyProjectionEnvelope(envelope, rosterPubkeyB64Url, { expectedApp, now });

    const prevVersion = this.projectionVersions.get(verified.app);
    if (!allowVersionReset && prevVersion !== undefined && verified.version < prevVersion) {
      throw new ValidationError(
        'projection_version_rollback',
        `Refusing older projection version ${verified.version} for app "${verified.app}" (current version is ${prevVersion})`,
        503,
      );
    }

    // Snapshot previous devices for this app so any active key that disappears,
    // rotates, or becomes revoked is permanently retired and its sessions purged.
    const previousDevices = [];
    for (const [id, dev] of this.devices.entries()) {
      if (dev.app === verified.app) {
        previousDevices.push(dev);
        this.devices.delete(id);
      }
    }

    const activePubkeysInNew = new Set();
    const activeByIdInNew = new Map();
    for (const dev of verified.devices) {
      if (dev && dev.device_id) {
        this.devices.set(dev.device_id, structuredClone(dev));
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

    this.projectionVersions.set(verified.app, verified.version);
    this.projection = {
      app: verified.app,
      version: verified.version,
      updated_at: verified.generated_at,
      expires_at: verified.expires_at,
    };
    this._persist();
    return { app: verified.app, version: verified.version, count: verified.devices.length };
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
