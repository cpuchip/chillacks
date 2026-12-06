#!/usr/bin/env node
/* test-agy-quota.mjs: quotaResetMs reads agy's Claude quota error. Run: node test-agy-quota.mjs */
import assert from "node:assert/strict";
import { quotaResetMs } from "./agy-quota.mjs";

const H = 3600_000, M = 60_000, S = 1000;
// the text agy printed on fermion, 2026-12-05 23:47Z
assert.equal(
  quotaResetMs("error: Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h5m49s."),
  4 * H + 5 * M + 49 * S,
);
assert.equal(quotaResetMs("Third-party quota reached ... Resets in 2d3h."), (2 * 24 + 3) * H); // a weekly bucket
assert.equal(quotaResetMs("Third-party quota reached ... Resets in 45m."), 45 * M);
assert.equal(quotaResetMs("Third-party quota reached. Please switch to Gemini models."), H); // no time named
assert.equal(quotaResetMs("turn ERROR: some other failure"), null);
assert.equal(quotaResetMs("RESOURCE_EXHAUSTED (code 429): rate limited, resets in 10m"), null); // not the Claude bucket
assert.equal(quotaResetMs(undefined), null);
console.log("test-agy-quota: 7 passed");
