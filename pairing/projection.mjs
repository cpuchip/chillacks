/**
 * pairing/projection.mjs: shared signed-projection loader and watcher helper
 * for House Device Pairing v1 (used by chillacks hub, portal, and muster).
 *
 * Verifies Ed25519-signed house.roster projection envelopes against a public
 * roster signing key, enforces fail-closed staleness and anti-rollback via
 * PairingStore.loadSignedProjection, and reports every device_id whose active
 * key disappeared, rotated, or became revoked so open streams can be dropped
 * immediately.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parsePublicKey, toBase64Url } from "./crypto.mjs";

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
function sleepMs(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, Math.max(1, ms));
}

/**
 * Parses a roster Ed25519 public key from either:
 * - a canonical base64url SPKI DER string,
 * - a PEM public key string ("-----BEGIN PUBLIC KEY-----..."), or
 * - a path to a file containing either format.
 */
export function resolveRosterPublicKey({ key = "", keyFile = "" } = {}) {
  let raw = "";
  if (keyFile) {
    raw = fs.readFileSync(keyFile, "utf8").trim();
  } else if (key) {
    raw = String(key).trim();
  }
  if (!raw) return "";
  if (raw.includes("BEGIN PUBLIC KEY")) {
    const keyObj = crypto.createPublicKey(raw);
    if (keyObj.asymmetricKeyType !== "ed25519") {
      throw new Error("Roster public key PEM must be an Ed25519 public key");
    }
    return toBase64Url(keyObj.export({ format: "der", type: "spki" }));
  }
  // Validate canonical Ed25519 SPKI base64url.
  parsePublicKey("ed25519", raw);
  return raw;
}

function readJsonWithRetry(filePath) {
  for (let attempt = 0; ; attempt++) {
    try {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch (err) {
      const retryable = err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES");
      if (retryable && attempt < 5) {
        sleepMs(5 + attempt * 5);
        continue;
      }
      throw err;
    }
  }
}

/**
 * Snapshots currently active devices for `app` (`device_id -> pubkey`).
 */
function snapshotActiveDevices(store, app) {
  const map = new Map();
  for (const dev of store.listDevices({ app, includeRevoked: false })) {
    if (dev.status === "active" && dev.device_id) {
      map.set(dev.device_id, dev.pubkey || "");
    }
  }
  return map;
}

/**
 * Loads and verifies a signed projection file into `store`.
 *
 * Returns:
 *   { ok: true, app, version, count, droppedDeviceIds: string[] }
 * or on failure:
 *   { ok: false, code, message, error }
 */
export function loadSignedProjectionFile({
  store,
  filePath,
  rosterPubkey,
  expectedApp,
  now = Date.now(),
  allowVersionReset = false,
}) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, code: "projection_missing", message: `Projection file not found: ${filePath}` };
  }
  const before = snapshotActiveDevices(store, expectedApp);
  let envelope;
  try {
    envelope = readJsonWithRetry(filePath);
  } catch (err) {
    return {
      ok: false,
      code: "projection_unreadable",
      message: `Projection file unreadable: ${err?.message || err}`,
      error: err,
    };
  }
  try {
    const res = store.loadSignedProjection(envelope, rosterPubkey, {
      expectedApp,
      now,
      allowVersionReset,
    });
    const after = snapshotActiveDevices(store, expectedApp);
    const droppedDeviceIds = [];
    for (const [deviceId, prevPubkey] of before.entries()) {
      const nextPubkey = after.get(deviceId);
      if (!nextPubkey || nextPubkey !== prevPubkey) {
        droppedDeviceIds.push(deviceId);
      }
    }
    return {
      ok: true,
      app: res.app,
      version: res.version,
      count: res.count,
      stale: Boolean(res.stale),
      changed: Boolean(res.changed),
      generated_at: res.generated_at,
      expires_at: res.expires_at,
      droppedDeviceIds,
    };
  } catch (err) {
    return {
      ok: false,
      code: err?.code || "projection_invalid",
      message: err?.message || String(err),
      error: err,
    };
  }
}

/**
 * Cold-start loader: tries `filePath` first; if missing, unreadable, tampered,
 * wrong-app, or rolled back, falls back to the re-verified last good signed
 * projection persisted in `store`. Fails closed (`store.projection = null`)
 * only when no valid signed copy exists at all (T273 2026-12-07 ruling).
 */
export function loadOrRestoreProjectionFile({
  store,
  filePath,
  rosterPubkey,
  expectedApp,
  now = Date.now(),
  allowVersionReset = false,
}) {
  const res = loadSignedProjectionFile({
    store,
    filePath,
    rosterPubkey,
    expectedApp,
    now,
    allowVersionReset,
  });
  if (res.ok) {
    return { ...res, restored: false };
  }
  const restored = store.restoreLastSignedProjection(rosterPubkey, {
    expectedApp,
    now,
    allowVersionReset,
  });
  if (restored.ok) {
    return {
      ok: true,
      restored: true,
      fallbackCode: res.code,
      fallbackMessage: res.message,
      app: restored.app,
      version: restored.version,
      count: restored.count,
      stale: Boolean(restored.stale),
      changed: false,
      generated_at: restored.generated_at,
      expires_at: restored.expires_at,
      droppedDeviceIds: [],
    };
  }
  store.projection = null;
  return res;
}

/**
 * Watches `path.dirname(filePath)` for changes to `path.basename(filePath)`
 * with debounce, calling `onReload(result)` on each reload and `onStaleChange`
 * once on fresh->stale and stale->fresh transitions. Also installs a lightweight
 * mtime poll fallback so platforms with missed fs.watch events still converge
 * within one sync.
 */
export function watchSignedProjectionFile({
  store,
  filePath,
  rosterPubkey,
  expectedApp,
  now = () => Date.now(),
  maxAgeMs = 300_000,
  initialStale = false,
  debounceMs = 80,
  pollMs = 1000,
  onReload = () => {},
  onError = () => {},
  onStaleChange = () => {},
}) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  let lastMtimeMs = 0;
  let lastSize = -1;
  let wasStale = Boolean(initialStale);
  let lastErrorKey = null;
  let timer = null;
  let watcher = null;
  let poller = null;

  function statFile() {
    try {
      const st = fs.statSync(filePath);
      return { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      return null;
    }
  }

  function checkStale() {
    if (!store.projection) return;
    const t = now();
    const curStale = store.isProjectionStale(t, maxAgeMs);
    if (curStale !== wasStale) {
      wasStale = curStale;
      const ageMs = Number.isFinite(store.projection.updated_at)
        ? Math.max(0, t - store.projection.updated_at)
        : 0;
      onStaleChange({ stale: curStale, version: store.projection.version, ageMs });
    }
  }

  function reloadNow(force = false) {
    const st = statFile();
    if (!force && st && st.mtimeMs === lastMtimeMs && st.size === lastSize) {
      checkStale();
      return null;
    }
    if (!force && !st && lastSize === -1) {
      checkStale();
      return null;
    }
    if (st) {
      lastMtimeMs = st.mtimeMs;
      lastSize = st.size;
    }
    const res = loadSignedProjectionFile({
      store,
      filePath,
      rosterPubkey,
      expectedApp,
      now: now(),
    });
    if (res.ok) {
      lastErrorKey = null;
      onReload(res);
    } else {
      const errKey = `${res.code}:${res.message}`;
      if (errKey !== lastErrorKey) {
        lastErrorKey = errKey;
        onError(res);
      }
    }
    checkStale();
    return res;
  }

  // Record initial stat so poll only triggers on real changes.
  const initSt = statFile();
  if (initSt) {
    lastMtimeMs = initSt.mtimeMs;
    lastSize = initSt.size;
  }

  try {
    fs.mkdirSync(dir, { recursive: true });
    watcher = fs.watch(dir, (_evt, fname) => {
      if (fname && fname !== base) return;
      clearTimeout(timer);
      timer = setTimeout(() => reloadNow(true), debounceMs);
    });
  } catch (err) {
    onError({ ok: false, code: "watch_unavailable", message: err?.message || String(err), error: err });
  }

  if (pollMs > 0) {
    poller = setInterval(() => reloadNow(false), pollMs);
    poller.unref();
  }

  return {
    reloadNow: () => reloadNow(true),
    close() {
      clearTimeout(timer);
      if (poller) clearInterval(poller);
      if (watcher) {
        try { watcher.close(); } catch {}
      }
    },
  };
}
