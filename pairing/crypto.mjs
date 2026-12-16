import crypto from 'node:crypto';

export const PROTOCOL_VERSION = 1;
export const SUPPORTED_ALGS = Object.freeze(['ed25519', 'ecdsa-p256-sha256']);
export const RESERVED_PQ_ALGS = Object.freeze(['ml-dsa-65', 'hybrid-ed25519-ml-dsa-65']);
export const DEVICE_KINDS = Object.freeze(['human', 'seat']);
export const PRIVILEGED_SCOPES = Object.freeze(['pair:approve', 'devices:revoke', 'devices:revoke_house']);

const APP_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SCOPE_RE = /^[a-z0-9:_-]{1,64}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
// Reject ASCII C0/DEL, Unicode C1 controls, bidirectional overrides/isolates
// (e.g. U+202E), and invisible format characters (review L1).
const UNSAFE_NAME_CHAR_RE = /[\p{Cc}\p{Cf}]/u;

export function isPrivilegedScope(scope) {
  return PRIVILEGED_SCOPES.includes(scope);
}

export function hasPrivilegedScopes(scopes) {
  return Array.isArray(scopes) && scopes.some((s) => PRIVILEGED_SCOPES.includes(s));
}

export class ValidationError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'ValidationError';
    this.code = code;
    this.status = status;
  }
}

export function toBase64Url(buf) {
  return Buffer.from(buf).toString('base64url');
}

export function fromBase64Url(str, fieldName = 'value') {
  if (typeof str !== 'string' || str.length === 0 || !B64URL_RE.test(str)) {
    throw new ValidationError('invalid_encoding', `${fieldName} must be unpadded base64url`);
  }
  const buf = Buffer.from(str, 'base64url');
  // Reject non-canonical trailing bits by verifying round-trip encoding.
  if (buf.toString('base64url') !== str) {
    throw new ValidationError('invalid_encoding', `${fieldName} is not canonical base64url`);
  }
  return buf;
}

export function canonicalJson(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(value)) {
      throw new ValidationError('invalid_json', 'Non-finite numbers are not allowed');
    }
    return JSON.stringify(value);
  }
  if (t === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  if (t === 'object') {
    const keys = Object.keys(value).sort();
    const parts = [];
    for (const k of keys) {
      const v = value[k];
      if (v === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${canonicalJson(v)}`);
    }
    return '{' + parts.join(',') + '}';
  }
  throw new ValidationError('invalid_json', `Unsupported value type: ${t}`);
}

export function parsePublicKey(alg, pubkeyB64Url) {
  if (!SUPPORTED_ALGS.includes(alg)) {
    throw new ValidationError(
      'unsupported_alg',
      `Unsupported algorithm "${alg}". Supported: ${SUPPORTED_ALGS.join(', ')}`,
    );
  }
  const spkiDer = fromBase64Url(pubkeyB64Url, 'pubkey');
  let keyObj;
  try {
    keyObj = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
  } catch {
    throw new ValidationError('invalid_pubkey', 'pubkey is not a valid SPKI DER public key');
  }
  if (alg === 'ed25519') {
    if (keyObj.asymmetricKeyType !== 'ed25519') {
      throw new ValidationError('pubkey_alg_mismatch', 'pubkey is not an Ed25519 key');
    }
  } else if (alg === 'ecdsa-p256-sha256') {
    if (
      keyObj.asymmetricKeyType !== 'ec' ||
      keyObj.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
    ) {
      throw new ValidationError('pubkey_alg_mismatch', 'pubkey is not a NIST P-256 EC key');
    }
  }
  // Re-export SPKI DER to ensure canonical encoding matches input bytes.
  const canonicalDer = keyObj.export({ format: 'der', type: 'spki' });
  if (!spkiDer.equals(canonicalDer)) {
    throw new ValidationError('invalid_pubkey', 'pubkey SPKI DER encoding is not canonical');
  }
  return { keyObj, spkiDer };
}

export function generateDeviceKeyPair(alg = 'ed25519') {
  if (!SUPPORTED_ALGS.includes(alg)) {
    throw new ValidationError(
      'unsupported_alg',
      `Unsupported algorithm "${alg}". Supported: ${SUPPORTED_ALGS.join(', ')}`,
    );
  }
  const pair =
    alg === 'ed25519'
      ? crypto.generateKeyPairSync('ed25519')
      : crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

  const spkiDer = pair.publicKey.export({ format: 'der', type: 'spki' });
  const publicKey = toBase64Url(spkiDer);
  const privateKeyPem = pair.privateKey.export({ format: 'pem', type: 'pkcs8' });
  return {
    alg,
    publicKey,
    privateKeyPem,
    fingerprint: publicKeyFingerprint(publicKey),
  };
}

export function publicKeyFingerprint(pubkeyB64Url) {
  const spkiDer = fromBase64Url(pubkeyB64Url, 'pubkey');
  const hex = crypto.createHash('sha256').update(spkiDer).digest('hex').slice(0, 16).toUpperCase();
  return `${hex.slice(0, 4)}:${hex.slice(4, 8)}:${hex.slice(8, 12)}:${hex.slice(12, 16)}`;
}

export function normalizeRequestFields(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError('invalid_request', 'Request body must be a JSON object');
  }
  const v = input.v ?? PROTOCOL_VERSION;
  if (v !== PROTOCOL_VERSION) {
    throw new ValidationError('unsupported_version', `Unsupported protocol version: ${v}`);
  }
  if (typeof input.app !== 'string' || !APP_RE.test(input.app)) {
    throw new ValidationError('invalid_app', 'app must match ^[a-z0-9][a-z0-9-]{0,62}$');
  }
  if (typeof input.device_name !== 'string') {
    throw new ValidationError('invalid_device_name', 'device_name must be a string');
  }
  const device_name = input.device_name.trim();
  if (device_name.length < 1 || device_name.length > 64 || UNSAFE_NAME_CHAR_RE.test(device_name)) {
    throw new ValidationError(
      'invalid_device_name',
      'device_name must be 1 to 64 printable characters without control, bidi, or invisible format characters',
    );
  }
  const device_kind = input.device_kind ?? 'human';
  if (typeof device_kind !== 'string' || !DEVICE_KINDS.includes(device_kind)) {
    throw new ValidationError(
      'invalid_device_kind',
      `device_kind must be one of: ${DEVICE_KINDS.join(', ')}`,
    );
  }
  if (!Array.isArray(input.scopes) || input.scopes.length === 0 || input.scopes.length > 32) {
    throw new ValidationError('invalid_scopes', 'scopes must be a non-empty array (max 32)');
  }
  const scopeSet = new Set();
  for (const s of input.scopes) {
    if (typeof s !== 'string' || !SCOPE_RE.test(s)) {
      throw new ValidationError('invalid_scopes', `Invalid scope: "${String(s)}"`);
    }
    scopeSet.add(s);
  }
  const scopes = [...scopeSet].sort();

  if (device_kind === 'seat' && hasPrivilegedScopes(scopes)) {
    throw new ValidationError(
      'privileged_scope_forbidden_for_seat',
      `Seats cannot request privileged scopes (${PRIVILEGED_SCOPES.join(', ')})`,
      403,
    );
  }

  const alg = input.alg;
  parsePublicKey(alg, input.pubkey);

  const normalized = {
    v: PROTOCOL_VERSION,
    app: input.app,
    device_kind,
    device_name,
    scopes,
    alg,
    pubkey: input.pubkey,
  };

  if (input.metadata !== undefined && input.metadata !== null) {
    if (typeof input.metadata !== 'object' || Array.isArray(input.metadata)) {
      throw new ValidationError('invalid_metadata', 'metadata must be a JSON object when provided');
    }
    const metaJson = canonicalJson(input.metadata);
    if (Buffer.byteLength(metaJson, 'utf8') > 4096) {
      throw new ValidationError('invalid_metadata', 'metadata exceeds 4096 bytes');
    }
    normalized.metadata = JSON.parse(metaJson);
  }

  return normalized;
}

export function assertHex64(value, fieldName) {
  if (typeof value !== 'string' || !HEX64_RE.test(value)) {
    throw new ValidationError('invalid_hex', `${fieldName} must be 64 lowercase hex characters`);
  }
  return value;
}

export function randomHex(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function computeCommitment(reqFields, rDHex) {
  const canonical = canonicalJson(reqFields);
  assertHex64(rDHex, 'r_d');
  return crypto
    .createHash('sha256')
    .update('house-pairing-v1:commit\0', 'utf8')
    .update(canonical, 'utf8')
    .update('\0', 'utf8')
    .update(rDHex, 'utf8')
    .digest('hex');
}

export function verifyCommitment(reqFields, rDHex, expectedCommitHex) {
  if (typeof rDHex !== 'string' || !HEX64_RE.test(rDHex)) return false;
  if (typeof expectedCommitHex !== 'string' || !HEX64_RE.test(expectedCommitHex)) return false;
  const actual = Buffer.from(computeCommitment(reqFields, rDHex), 'hex');
  const expected = Buffer.from(expectedCommitHex, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

export function deriveComparisonCode(reqFields, rDHex, rSHex) {
  const canonical = canonicalJson(reqFields);
  assertHex64(rDHex, 'r_d');
  assertHex64(rSHex, 'r_s');
  const digest = crypto
    .createHash('sha256')
    .update('house-pairing-v1:sas\0', 'utf8')
    .update(canonical, 'utf8')
    .update('\0', 'utf8')
    .update(rDHex, 'utf8')
    .update('\0', 'utf8')
    .update(rSHex, 'utf8')
    .digest();
  const num = Number(digest.readBigUInt64BE(0) % 1_000_000n);
  const code = String(num).padStart(6, '0');
  return { code, formatted: `${code.slice(0, 3)}-${code.slice(3)}` };
}

export function normalizeComparisonCode(input) {
  if (typeof input !== 'string') {
    throw new ValidationError('invalid_code', 'comparison_code must be a 6-digit string');
  }
  const stripped = input.trim().replace(/^(\d{3})[-\s](\d{3})$/, '$1$2');
  if (!/^\d{6}$/.test(stripped)) {
    throw new ValidationError('invalid_code', 'comparison_code must be 6 digits (e.g. 042819 or 042-819)');
  }
  return stripped;
}

export function buildPopMessage({ request_id, commit_d, r_d, r_s }) {
  return Buffer.from(
    `house-pairing-v1:pop\0${request_id}\0${commit_d}\0${r_d}\0${r_s}`,
    'utf8',
  );
}

export function buildAuthMessage({ app, device_id, challenge_id, nonce }) {
  return Buffer.from(
    `house-pairing-v1:auth\0${app}\0${device_id}\0${challenge_id}\0${nonce}`,
    'utf8',
  );
}

/**
 * Domain-separated payload signed by BOTH the old key and the new key during
 * seat key self-rotation (review M6, L3). `scope` is `'roster'` for house-wide
 * rotation or the verifier's configured app name for single-app deployments.
 */
export function buildRotateMessage({
  scope = 'roster',
  device_id,
  challenge_id,
  nonce,
  new_alg,
  new_pubkey,
}) {
  return Buffer.from(
    `house-pairing-v1:rotate\0${scope}\0${device_id}\0${challenge_id}\0${nonce}\0${new_alg}\0${new_pubkey}`,
    'utf8',
  );
}

export function signBytes(alg, privateKeyPem, messageBuf) {
  if (!SUPPORTED_ALGS.includes(alg)) {
    throw new ValidationError('unsupported_alg', `Unsupported algorithm "${alg}"`);
  }
  const keyObj = crypto.createPrivateKey(privateKeyPem);
  const msg = Buffer.isBuffer(messageBuf) ? messageBuf : Buffer.from(messageBuf, 'utf8');
  if (alg === 'ed25519') {
    return toBase64Url(crypto.sign(null, msg, keyObj));
  }
  if (alg === 'ecdsa-p256-sha256') {
    return toBase64Url(crypto.sign('sha256', msg, { key: keyObj, dsaEncoding: 'ieee-p1363' }));
  }
  throw new ValidationError('unsupported_alg', `Unsupported algorithm "${alg}"`);
}

export function verifyBytes(alg, pubkeyB64Url, messageBuf, signatureB64Url) {
  if (!SUPPORTED_ALGS.includes(alg)) return false;
  let keyObj;
  let sig;
  try {
    ({ keyObj } = parsePublicKey(alg, pubkeyB64Url));
    sig = fromBase64Url(signatureB64Url, 'signature');
  } catch {
    return false;
  }
  const msg = Buffer.isBuffer(messageBuf) ? messageBuf : Buffer.from(messageBuf, 'utf8');
  try {
    if (alg === 'ed25519') {
      if (sig.length !== 64) return false;
      return crypto.verify(null, msg, keyObj, sig);
    }
    if (alg === 'ecdsa-p256-sha256') {
      if (sig.length !== 64) return false;
      return crypto.verify('sha256', msg, { key: keyObj, dsaEncoding: 'ieee-p1363' }, sig);
    }
  } catch {
    return false;
  }
  return false;
}

export function hashSessionToken(token) {
  if (typeof token !== 'string' || token.length === 0) {
    throw new ValidationError('invalid_token', 'Session token must be a non-empty string');
  }
  return crypto
    .createHash('sha256')
    .update('house-pairing-v1:session\0', 'utf8')
    .update(token, 'utf8')
    .digest('hex');
}

export function hashVoucherToken(token) {
  if (typeof token !== 'string' || token.length === 0) {
    throw new ValidationError('invalid_voucher', 'Voucher token must be a non-empty string');
  }
  return crypto
    .createHash('sha256')
    .update('house-pairing-v1:voucher\0', 'utf8')
    .update(token, 'utf8')
    .digest('hex');
}

export function buildProjectionMessage({ v, app, version, generated_at, expires_at, devices }) {
  const payload = { v, app, version, generated_at, expires_at, devices };
  return Buffer.from(`house-pairing-v1:projection\0${canonicalJson(payload)}`, 'utf8');
}

export function signProjectionEnvelope(
  { v = PROTOCOL_VERSION, app, version, generated_at, expires_at, devices },
  privateKeyPem,
) {
  if (v !== PROTOCOL_VERSION) {
    throw new ValidationError('unsupported_version', `Unsupported projection version: ${v}`);
  }
  if (typeof app !== 'string' || !APP_RE.test(app)) {
    throw new ValidationError('invalid_app', 'Projection app must be a valid app identifier');
  }
  if (!Number.isInteger(version) || version < 0) {
    throw new ValidationError('invalid_projection', 'Projection version must be a non-negative integer');
  }
  if (typeof generated_at !== 'number' || typeof expires_at !== 'number' || expires_at <= generated_at) {
    throw new ValidationError('invalid_projection', 'Projection requires valid generated_at < expires_at');
  }
  if (!Array.isArray(devices)) {
    throw new ValidationError('invalid_projection', 'Projection devices must be an array');
  }
  const body = { v, app, version, generated_at, expires_at, devices };
  const signature = signBytes('ed25519', privateKeyPem, buildProjectionMessage(body));
  return { ...body, signature };
}

export function verifyProjectionEnvelope(
  envelope,
  rosterPubkeyB64Url,
  { expectedApp = null, now = Date.now(), rejectExpired = false } = {},
) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new ValidationError('invalid_projection', 'Projection envelope must be an object', 503);
  }
  if (envelope.v !== PROTOCOL_VERSION) {
    throw new ValidationError('invalid_projection', `Unsupported projection version: ${envelope.v}`, 503);
  }
  if (expectedApp && envelope.app !== expectedApp) {
    throw new ValidationError(
      'projection_app_mismatch',
      `Projection app "${envelope.app}" does not match expected app "${expectedApp}"`,
      503,
    );
  }
  if (
    typeof envelope.generated_at !== 'number' ||
    typeof envelope.expires_at !== 'number' ||
    !Number.isInteger(envelope.version) ||
    !Array.isArray(envelope.devices) ||
    typeof envelope.signature !== 'string'
  ) {
    throw new ValidationError('invalid_projection', 'Projection envelope is missing required fields', 503);
  }
  const msg = buildProjectionMessage(envelope);
  const ok = verifyBytes('ed25519', rosterPubkeyB64Url, msg, envelope.signature);
  if (!ok) {
    throw new ValidationError(
      'projection_invalid_signature',
      'Projection envelope signature failed verification',
      503,
    );
  }
  const stale = now >= envelope.expires_at;
  if (rejectExpired && stale) {
    throw new ValidationError('projection_stale', 'Signed projection envelope has expired', 503);
  }
  return {
    v: envelope.v,
    app: envelope.app,
    version: envelope.version,
    generated_at: envelope.generated_at,
    expires_at: envelope.expires_at,
    stale,
    devices: envelope.devices,
  };
}

export const REVOCATION_OVERLAY_TYPE = 'revocation-overlay';

export function buildRevocationOverlayMessage({ v, type = REVOCATION_OVERLAY_TYPE, app, version, generated_at, revoked }) {
  const payload = { v, type, app, version, generated_at, revoked };
  return Buffer.from(`house-pairing-v1:revocation-overlay\0${canonicalJson(payload)}`, 'utf8');
}

export function signRevocationOverlayEnvelope(
  { v = PROTOCOL_VERSION, app, version, generated_at, revoked },
  privateKeyPem,
) {
  if (v !== PROTOCOL_VERSION) {
    throw new ValidationError('unsupported_version', `Unsupported overlay version: ${v}`);
  }
  if (typeof app !== 'string' || !APP_RE.test(app)) {
    throw new ValidationError('invalid_app', 'Overlay app must be a valid app identifier');
  }
  if (!Number.isInteger(version) || version < 1) {
    throw new ValidationError('invalid_overlay', 'Overlay version must be a positive integer');
  }
  if (typeof generated_at !== 'number' || !Number.isFinite(generated_at)) {
    throw new ValidationError('invalid_overlay', 'Overlay requires numeric generated_at');
  }
  if (!Array.isArray(revoked)) {
    throw new ValidationError('invalid_overlay', 'Overlay revoked list must be an array');
  }
  const normalizedRevoked = revoked
    .map((entry) => {
      if (!entry || typeof entry !== 'object' || typeof entry.device_id !== 'string' || !entry.device_id.trim()) {
        throw new ValidationError('invalid_overlay', 'Each revoked overlay entry requires device_id');
      }
      return {
        device_id: entry.device_id.trim(),
        ...(entry.device_name ? { device_name: String(entry.device_name) } : {}),
        revoked_at: Number.isFinite(entry.revoked_at) ? entry.revoked_at : generated_at,
        ...(entry.reason ? { reason: String(entry.reason) } : {}),
      };
    })
    .sort((a, b) => a.device_id.localeCompare(b.device_id));
  const body = {
    v,
    type: REVOCATION_OVERLAY_TYPE,
    app,
    version,
    generated_at,
    revoked: normalizedRevoked,
  };
  const signature = signBytes('ed25519', privateKeyPem, buildRevocationOverlayMessage(body));
  return { ...body, signature };
}

export function verifyRevocationOverlayEnvelope(
  envelope,
  rosterPubkeyB64Url,
  { expectedApp = null } = {},
) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new ValidationError('invalid_overlay', 'Revocation overlay envelope must be an object', 503);
  }
  if (envelope.v !== PROTOCOL_VERSION) {
    throw new ValidationError('invalid_overlay', `Unsupported overlay version: ${envelope.v}`, 503);
  }
  if (envelope.type !== REVOCATION_OVERLAY_TYPE) {
    throw new ValidationError(
      'invalid_overlay',
      `Revocation overlay type must be "${REVOCATION_OVERLAY_TYPE}"`,
      503,
    );
  }
  if (expectedApp && envelope.app !== expectedApp) {
    throw new ValidationError(
      'overlay_app_mismatch',
      `Overlay app "${envelope.app}" does not match expected app "${expectedApp}"`,
      503,
    );
  }
  if (
    typeof envelope.generated_at !== 'number' ||
    !Number.isInteger(envelope.version) ||
    envelope.version < 1 ||
    !Array.isArray(envelope.revoked) ||
    typeof envelope.signature !== 'string'
  ) {
    throw new ValidationError('invalid_overlay', 'Revocation overlay is missing required fields', 503);
  }
  const msg = buildRevocationOverlayMessage(envelope);
  const ok = verifyBytes('ed25519', rosterPubkeyB64Url, msg, envelope.signature);
  if (!ok) {
    throw new ValidationError(
      'overlay_invalid_signature',
      'Revocation overlay signature failed verification',
      503,
    );
  }
  return {
    v: envelope.v,
    type: envelope.type,
    app: envelope.app,
    version: envelope.version,
    generated_at: envelope.generated_at,
    revoked: envelope.revoked,
  };
}

export function constantTimeEqualText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}
