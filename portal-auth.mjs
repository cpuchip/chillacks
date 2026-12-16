/* portal-auth.mjs: muster-style one-time sign-in codes, HttpOnly session cookies,
 * revocable device sessions, same-origin checks, and ntfy paging for portal.mjs.
 *
 * Only SHA-256 hashes of codes and session tokens are persisted on disk (mode 0600,
 * atomic temp-file + rename). Every read reloads from disk so CLI commands
 * (`node portal.mjs signin`, `sessions`, `revoke`) take effect immediately on a
 * running portal process.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const COOKIE_NAME = "chillacks_session";
export const CODE_TTL_MS = 15 * 60 * 1000;
export const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const NTFY_TIMEOUT_MS = 10 * 1000;
const LOCK_STALE_MS = 10 * 1000;
const LOCK_WAIT_MS = 10 * 1000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, Math.max(1, ms));
}

function isTransientWinFsErr(err) {
  return Boolean(err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES"));
}

function withFileLock(filePath, fn) {
  if (!filePath) return fn();
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = `${filePath}.lock`;
  const ownerTag = `${process.pid} ${Date.now()} ${crypto.randomBytes(8).toString("hex")}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let acquired = false;
  let absentPermErrors = 0;
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeSync(fd, `${ownerTag}\n`);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      const isExist = Boolean(err && err.code === "EEXIST");
      // On Windows NTFS, opening a lockfile during another process's unlink
      // (STATUS_DELETE_PENDING) surfaces as EPERM/EACCES/EBUSY rather than EEXIST.
      if (!isExist && !isTransientWinFsErr(err)) throw err;
      if (!isExist) {
        if (!fs.existsSync(lockPath)) {
          absentPermErrors += 1;
          if (absentPermErrors >= 20) throw err;
        } else {
          absentPermErrors = 0;
        }
        if (Date.now() >= deadline) throw err;
        sleepMs(5 + Math.floor(Math.random() * 12));
        continue;
      }
      absentPermErrors = 0;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          try { fs.unlinkSync(lockPath); } catch {}
          continue;
        }
      } catch {
        // lock disappeared or was transiently busy between open and stat; retry
        sleepMs(2 + Math.floor(Math.random() * 6));
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`portal-auth: timed out waiting for lock ${lockPath}`);
      }
      sleepMs(5 + Math.floor(Math.random() * 12));
    }
  }
  try {
    return fn();
  } finally {
    for (let attempt = 0; attempt < 15; attempt++) {
      try {
        const current = fs.readFileSync(lockPath, "utf8").trim();
        if (current && current !== ownerTag) break;
        fs.unlinkSync(lockPath);
        break;
      } catch (err) {
        if (err && err.code === "ENOENT") break;
        if (!isTransientWinFsErr(err)) break;
        sleepMs(5 + attempt * 5);
      }
    }
  }
}

const sha256 = (s) => crypto.createHash("sha256").update(String(s), "utf8").digest("hex");
const newSecret = (prefix, bytes = 24) => prefix + crypto.randomBytes(bytes).toString("base64url");
const eqHex = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length || a.length !== 64) return false;
  return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
};

const cleanText = (s, max = 80) =>
  String(s ?? "")
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, " ")
    .trim()
    .slice(0, max);

export function openAuthStore(filePath) {
  function load({ throwOnBusy = false } = {}) {
    if (!filePath || !fs.existsSync(filePath)) return { v: 1, codes: [], sessions: [] };
    for (let attempt = 0; ; attempt++) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        return {
          v: 1,
          codes: Array.isArray(parsed.codes) ? parsed.codes : [],
          sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
        };
      } catch (err) {
        if (err && err.code === "ENOENT") return { v: 1, codes: [], sessions: [] };
        if (isTransientWinFsErr(err) && attempt < 15) {
          sleepMs(5 + attempt * 5);
          continue;
        }
        if (throwOnBusy && isTransientWinFsErr(err)) throw err;
        return { v: 1, codes: [], sessions: [] };
      }
    }
  }

  function save(data) {
    if (!filePath) return;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, codes: data.codes, sessions: data.sessions }, null, 2) + "\n", {
        mode: 0o600,
      });
      for (let attempt = 0; ; attempt++) {
        try {
          fs.renameSync(tmp, filePath);
          break;
        } catch (err) {
          const retryable = err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES");
          if (!retryable || attempt >= 15) throw err;
          sleepMs(10 + attempt * 5);
        }
      }
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      throw err;
    }
  }

  return {
    filePath,

    /** Mints a single-use sign-in code valid for ttlMs (default 15 minutes). */
    signinCode(name, { label = "", now = Date.now(), ttlMs = CODE_TTL_MS } = {}) {
      const cleanName = cleanText(name, 64);
      if (!cleanName) throw new Error("a sign-in name is required");
      return withFileLock(filePath, () => {
        const data = load({ throwOnBusy: true });
        // Prune codes older than 24h past expiry so the file stays bounded.
        const keepAfter = now - 24 * 60 * 60 * 1000;
        data.codes = data.codes.filter((c) => c && Number.isFinite(c.expires) && c.expires >= keepAfter);
        const code = newSecret("once_", 24);
        data.codes.push({
          hash: sha256(code),
          name: cleanName,
          label: cleanText(label, 64),
          created: now,
          expires: now + ttlMs,
          used: null,
        });
        save(data);
        return code;
      });
    },

    /** Checks whether a sign-in code is currently unspent and unexpired without spending it. */
    peekCode(code, { now = Date.now() } = {}) {
      if (typeof code !== "string" || !code.trim()) return false;
      const h = sha256(code.trim());
      const data = load();
      const row = data.codes.find((c) => c && eqHex(c.hash, h));
      return Boolean(row && row.used === null && Number.isFinite(row.expires) && now <= row.expires);
    },

    /** Redeems a one-time code once and mints a revocable session cookie token. */
    redeem(code, { now = Date.now(), ttlMs = SESSION_TTL_MS, userAgent = "" } = {}) {
      if (typeof code !== "string" || !code.trim()) return null;
      const h = sha256(code.trim());
      return withFileLock(filePath, () => {
        const data = load({ throwOnBusy: true });
        const row = data.codes.find((c) => c && eqHex(c.hash, h));
        if (!row || row.used !== null || !Number.isFinite(row.expires) || now > row.expires) return null;
        row.used = now;
        const session = newSecret("ses_", 32);
        const id = "d_" + crypto.randomBytes(6).toString("hex");
        const expires = now + ttlMs;
        data.sessions.push({
          id,
          hash: sha256(session),
          name: row.name,
          label: row.label || "",
          userAgent: cleanText(userAgent, 120),
          created: now,
          expires,
          revoked: null,
        });
        save(data);
        return { id, session, name: row.name, label: row.label || "", expires };
      });
    },

    /** Verifies a session cookie value against persisted hashes on disk. */
    verify(sessionToken, { now = Date.now() } = {}) {
      if (typeof sessionToken !== "string" || !sessionToken) return null;
      const h = sha256(sessionToken);
      const data = load();
      const row = data.sessions.find((s) => s && eqHex(s.hash, h));
      if (!row || row.revoked !== null || !Number.isFinite(row.expires) || now > row.expires) return null;
      return {
        id: row.id,
        name: row.name,
        label: row.label || "",
        userAgent: row.userAgent || "",
        created: row.created,
        expires: row.expires,
      };
    },

    /** Lists sessions without exposing hashes or secrets. */
    listSessions({ now = Date.now() } = {}) {
      const data = load();
      return data.sessions
        .map((s) => ({
          id: s.id,
          name: s.name,
          label: s.label || "",
          userAgent: s.userAgent || "",
          created: s.created,
          expires: s.expires,
          revoked: s.revoked ?? null,
          active: s.revoked === null && Number.isFinite(s.expires) && now <= s.expires,
        }))
        .sort((a, b) => (b.created || 0) - (a.created || 0));
    },

    /** Revokes one session by its display id. */
    revokeSession(id, { now = Date.now() } = {}) {
      if (typeof id !== "string" || !id) return false;
      return withFileLock(filePath, () => {
        const data = load({ throwOnBusy: true });
        const row = data.sessions.find((s) => s && s.id === id);
        if (!row) return false;
        if (row.revoked === null) {
          row.revoked = now;
          save(data);
        }
        return true;
      });
    },

    /** Revokes all active sessions (optionally for one name). */
    revokeAll(name = null, { now = Date.now() } = {}) {
      return withFileLock(filePath, () => {
        const data = load({ throwOnBusy: true });
        let count = 0;
        for (const s of data.sessions) {
          if (!s || s.revoked !== null) continue;
          if (name && s.name !== name) continue;
          s.revoked = now;
          count++;
        }
        if (count > 0) save(data);
        return count;
      });
    },
  };
}

export function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) {
      try {
        out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        // ignore malformed cookie encoding
      }
    }
  }
  return out;
}

export function isSameOrigin(req, { publicOrigin = null, secure = false } = {}) {
  const origin = req.headers.origin;
  if (typeof origin !== "string" || !origin) return false;
  if (publicOrigin) return origin === publicOrigin;
  const host = req.headers.host;
  if (!host) return false;
  return origin === `${secure ? "https" : "http"}://${host}`;
}

export function sessionCookieHeader(token, { maxAge, secure = false } = {}) {
  const age = Math.max(0, Math.floor(Number(maxAge) || 0));
  return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${secure ? "; Secure" : ""}`;
}

export function clearCookieHeader({ secure = false } = {}) {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
}

function secretFrom(file) {
  if (!file) return "";
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

const headerVal = (s) => String(s).replace(/[^\x20-\x7e]/g, "?").slice(0, 200);

/** Sends a push notification over ntfy (same contract as muster's notify.mjs). */
export function makeNtfy(cfg, { fetch: f = globalThis.fetch } = {}) {
  if (!cfg || !cfg.url || !cfg.topic) return null;
  return async function page({ title, message, priority = 3, tags = "", click = "" }) {
    const token = cfg.token || secretFrom(cfg.tokenFile);
    const headers = { Title: headerVal(title), Priority: String(priority) };
    if (tags) headers.Tags = headerVal(tags);
    if (click) headers.Click = headerVal(click);
    if (token) headers.Authorization = "Bearer " + token;
    const res = await f(cfg.url.replace(/\/+$/, "") + "/" + encodeURIComponent(cfg.topic), {
      method: "POST",
      headers,
      body: message,
      signal: AbortSignal.timeout(NTFY_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error("ntfy " + res.status);
    return true;
  };
}
