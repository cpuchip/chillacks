/* agy-quota.mjs: read agy's "Third-party quota reached" error and say how long until it resets.
 *
 * agy bills Claude models from their own 5-hour and weekly buckets, apart from Gemini's. When the Claude bucket is
 * empty a turn ends with, for example:
 *   Third-party quota reached. Please switch to Gemini models ... Resets in 4h5m49s.
 * quotaResetMs(text) returns the wait in milliseconds, an hour when the text names no reset time, or null when the
 * text is not that error.
 */
const DEFAULT_MS = 60 * 60 * 1000;

export function quotaResetMs(text) {
  const s = String(text || "");
  if (!/third-party quota reached/i.test(s)) return null;
  const m = /resets in\s*(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?/i.exec(s);
  if (!m || !(m[1] || m[2] || m[3] || m[4])) return DEFAULT_MS;
  const [d, h, min, sec] = [m[1], m[2], m[3], m[4]].map((x) => Number(x) || 0);
  return (((d * 24 + h) * 60 + min) * 60 + sec) * 1000;
}
