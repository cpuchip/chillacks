#!/usr/bin/env node
/* test-agy-quota.mjs: quotaResetMs reads agy's Claude quota error. Run: node test-agy-quota.mjs */
import assert from "node:assert/strict";
import { DEFAULT_MS, MIN_MS, PAD_MS, quotaResetMs } from "./agy-quota.mjs";

const D = 24 * 3600_000, H = 3600_000, M = 60_000, S = 1000;
let passed = 0;
const eq = (actual, expected, label) => {
  assert.equal(actual, expected, label);
  passed++;
};

// the text agy printed on fermion, 2026-12-05 23:47Z (parsed + 30 s pad)
eq(
  quotaResetMs("error: Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h5m49s."),
  4 * H + 5 * M + 49 * S + PAD_MS,
  "fermion 4h5m49s",
);
eq(quotaResetMs("Third-party quota reached ... Resets in 2d3h."), 2 * D + 3 * H + PAD_MS, "2d3h");
eq(quotaResetMs("Third-party quota reached ... Resets in 45m."), 45 * M + PAD_MS, "45m");
eq(quotaResetMs("Third-party quota reached ... Resets in 1w2d."), 9 * D + PAD_MS, "1w2d");

// Floor to at least 60 s and prevent "0s" / "ms" from looping or misparsing as minutes
eq(quotaResetMs("Third-party quota reached ... Resets in 0s."), MIN_MS, "0s floored to 60 s");
eq(quotaResetMs("Third-party quota reached ... Resets in 0m0s."), MIN_MS, "0m0s floored to 60 s");
eq(quotaResetMs("Third-party quota reached ... Resets in 500ms."), MIN_MS, "500ms is ms (not 500 minutes), floored to 60 s");
eq(quotaResetMs("Third-party quota reached ... Resets in 250 milliseconds."), MIN_MS, "milliseconds floored to 60 s");

// Fractional seconds & hours
eq(quotaResetMs("Third-party quota reached ... Resets in 45.2s."), 45_200 + PAD_MS, "45.2s + 30s pad");
eq(quotaResetMs("Third-party quota reached ... Resets in 1m45.2s."), M + 45_200 + PAD_MS, "1m45.2s + 30s pad");
eq(quotaResetMs("Third-party quota reached ... Resets in 1.5 hours."), 90 * M + PAD_MS, "1.5 hours");

// Spelled-out multi-unit durations
eq(quotaResetMs("Third-party quota reached ... Resets in 2 hours 15 minutes."), 2 * H + 15 * M + PAD_MS, "2 hours 15 minutes");
eq(
  quotaResetMs("Third-party quota reached ... Resets in 1 day, 4 hours and 30.5 seconds."),
  D + 4 * H + 30_500 + PAD_MS,
  "1 day, 4 hours and 30.5 seconds",
);
eq(quotaResetMs("Third-party quota reached ... Resets in 30 mins."), 30 * M + PAD_MS, "30 mins");

// Fallback to 1 h when no parseable duration is present (never misread unrelated words like "months")
eq(quotaResetMs("Third-party quota reached. Please switch to Gemini models."), DEFAULT_MS, "no time named");
eq(quotaResetMs("Third-party quota reached. Resets in a few minutes."), DEFAULT_MS, "non-numeric text");
eq(quotaResetMs("Third-party quota reached. Resets in 500months."), DEFAULT_MS, "months not misread as minutes");

// Non-quota errors return null
eq(quotaResetMs("turn ERROR: some other failure"), null, "other error");
eq(quotaResetMs("RESOURCE_EXHAUSTED (code 429): rate limited, resets in 10m"), null, "429 not third-party quota");
eq(quotaResetMs(undefined), null, "undefined");

console.log(`test-agy-quota: ${passed} passed`);
