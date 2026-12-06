/* agy-quota.mjs: read agy's "Third-party quota reached" error and say how long until it resets.
 *
 * agy bills Claude models from their own 5-hour and weekly buckets, apart from Gemini's. When the Claude bucket is
 * empty a turn ends with, for example:
 *   Third-party quota reached. Please switch to Gemini models ... Resets in 4h5m49s.
 * quotaResetMs(text) returns the wait in milliseconds (padded by 30 s and floored to 60 s so clock skew or "0s"
 * never spins), an hour when the text names no reset time, or null when the text is not that error.
 */
export const DEFAULT_MS = 60 * 60 * 1000;
export const MIN_MS = 60 * 1000;
export const PAD_MS = 30 * 1000;

const UNIT_MS = {
  w: 7 * 86_400_000,
  d: 86_400_000,
  h: 3_600_000,
  m: 60_000,
  s: 1_000,
  ms: 1,
};

// Order puts ms/milliseconds before m/minutes so "500ms" never matches "m".
const UNIT_RE =
  /^(\d+(?:\.\d+)?)\s*(milliseconds?|msecs?|ms|weeks?|wks?|w|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/i;
const SEP_RE = /^(?:[\s,]+(?:and\s+)?|\s+)/i;

export function quotaResetMs(text, { minMs = MIN_MS, padMs = PAD_MS } = {}) {
  const s = String(text || "");
  if (!/third-party quota reached/i.test(s)) return null;
  const start = /resets in\s+/i.exec(s);
  if (!start) return DEFAULT_MS;

  let rest = s.slice(start.index + start[0].length);
  let total = 0;
  let matched = false;
  while (rest.length > 0) {
    const m = UNIT_RE.exec(rest);
    if (!m) break;
    matched = true;
    const u = m[2].toLowerCase();
    const key = u.startsWith("ms") || u.startsWith("milli") ? "ms" : u[0];
    total += Number(m[1]) * UNIT_MS[key];
    rest = rest.slice(m[0].length);
    const sep = SEP_RE.exec(rest);
    if (sep) rest = rest.slice(sep[0].length);
  }
  if (!matched) return DEFAULT_MS;
  return Math.max(minMs, Math.round(total) + padMs);
}
