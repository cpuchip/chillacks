#!/usr/bin/env node
/* test-ledger.mjs — the claims ledger, pure: no hub, no clock, no disk.
 *
 * The foreman was woken 109 times in one day to read claims and releases and
 * ack them (wake census, 2026-10-16). Each was arithmetic: does this cap fit
 * under the box's budget, is the thing already held. This file is that
 * arithmetic as a table the hub can run without waking anyone.
 *
 * Every grant here has a refusal beside it that must go red if the rule is
 * removed: a ledger that only ever says yes passes any test that only asks
 * for a yes.
 *
 * Time is passed in, never read: a lease that expires is a test case, not a
 * fifteen-minute wait.
 */
import { newLedger, decide, apply, sweep, view, replay } from "./claims.mjs";

let fails = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? "  — " + detail : ""}`);
  if (!ok) fails++;
};

const FOREMAN = "foreman";
const BUDGETS = {
  boxa: { mem_gib: 16, max_minutes: 1440, route: "boxa-steward" },
  boxb: { closed: "boxb's headroom is read from the box, and it has no monitor yet", route: "foreman" },
};
const T0 = Date.parse("2026-10-16T06:00:00Z");
const min = (n) => n * 60_000;

/** decide, and on a grant apply it, as the hub will. Returns the decision. */
function claim(L, from, req, now = T0) {
  const d = decide(L, { from, ...req }, now);
  if (d.ok) apply(L, d.record);
  return d;
}

// ── old shape: what every running shim sends today ─────────────────────────
{
  const L = newLedger(BUDGETS, { foreman: FOREMAN });
  const a = claim(L, "alice", { resource: ":8080" });
  const b = claim(L, "bob", { resource: ":8080" });
  check("old shape: first claim wins", a.ok === true, JSON.stringify(a));
  check("old shape: second claim names the holder", b.ok === false && b.code === "held" && b.held_by === "alice", JSON.stringify(b));
  check("old shape: unbudgeted, 15-minute lease", a.ok && a.record.box === null && a.record.cap_gib === null && a.record.minutes === 15);
  sweep(L, T0 + min(16));
  const c = claim(L, "bob", { resource: ":8080" }, T0 + min(16));
  check("old shape: an expired lease frees the resource", c.ok === true, JSON.stringify(c));
}

// ── renewal extends the lease (the live hub keeps `since`, so it does not) ──
{
  const L = newLedger(BUDGETS, { foreman: FOREMAN });
  claim(L, "alice", { resource: ":8080" }, T0);
  const r = claim(L, "alice", { resource: ":8080" }, T0 + min(10));
  check("renewal by the holder is granted", r.ok === true);
  sweep(L, T0 + min(20));
  const b = claim(L, "bob", { resource: ":8080" }, T0 + min(20));
  check("renewal extends expiry from the renewal, not the first claim", b.ok === false && b.code === "held", JSON.stringify(b));
  check("renewal keeps the original since", r.ok && r.record.since === new Date(T0).toISOString(), r.ok && r.record.since);
}

// ── budgets: the sum of caps on a box stays under the box's figure ──────────
{
  const L = newLedger(BUDGETS, { foreman: FOREMAN });
  const a = claim(L, "carol", { resource: "carol-mut-1", box: "boxa", cap_gib: 8, minutes: 60 });
  const b = claim(L, "dave", { resource: "dave-build", box: "boxa", cap_gib: 6, minutes: 30 });
  const c = claim(L, "erin", { resource: "erin-clang", box: "boxa", cap_gib: 4, minutes: 20 });
  check("a claim that fits is granted", a.ok === true, JSON.stringify(a));
  check("a second that still fits is granted (8+6=14 of 16)", b.ok === true, JSON.stringify(b));
  check("one that would cross the budget is refused (14+4 > 16)", c.ok === false && c.code === "over_budget", JSON.stringify(c));
  check("the refusal carries the sum, the budget and the holders",
    !c.ok && c.in_use_gib === 14 && c.budget_gib === 16 && c.holders?.length === 2, JSON.stringify(c));
  check("a full box wakes nobody (route null; the claimant retries)", !c.ok && c.route === null, JSON.stringify(c));
  const d = claim(L, "erin", { resource: "erin-clang", box: "boxa", cap_gib: 2, minutes: 20 });
  check("exactly at the budget is granted (14+2 = 16)", d.ok === true, JSON.stringify(d));
  check("view sums the box", view(L, T0).boxes.boxa.in_use_gib === 16, JSON.stringify(view(L, T0).boxes));
}

// ── a release returns its cap to the box ───────────────────────────────────
{
  const L = newLedger(BUDGETS, { foreman: FOREMAN });
  claim(L, "carol", { resource: "carol-mut-1", box: "boxa", cap_gib: 12, minutes: 60 });
  const no = claim(L, "frank", { resource: "frank-doc", box: "boxa", cap_gib: 8, minutes: 10 });
  const notHolder = claim(L, "frank", { resource: "carol-mut-1", release: true });
  const rel = claim(L, "carol", { resource: "carol-mut-1", release: true });
  const yes = claim(L, "frank", { resource: "frank-doc", box: "boxa", cap_gib: 8, minutes: 10 });
  check("over budget before the release", no.ok === false && no.code === "over_budget");
  check("a non-holder cannot release", notHolder.ok === false && notHolder.code === "not_holder", JSON.stringify(notHolder));
  check("the holder can release", rel.ok === true && rel.record.kind === "release");
  check("after the release the same claim fits", yes.ok === true, JSON.stringify(yes));
  const again = claim(L, "carol", { resource: "carol-mut-1", release: true });
  check("releasing what nobody holds is ok and changes nothing", again.ok === true && view(L, T0).boxes.boxa.in_use_gib === 8);
}

// ── an expired lease returns its cap ───────────────────────────────────────
{
  const L = newLedger(BUDGETS, { foreman: FOREMAN });
  claim(L, "carol", { resource: "carol-mut-1", box: "boxa", cap_gib: 12, minutes: 30 }, T0);
  const early = claim(L, "frank", { resource: "frank-doc", box: "boxa", cap_gib: 8, minutes: 10 }, T0 + min(29));
  const late = claim(L, "frank", { resource: "frank-doc", box: "boxa", cap_gib: 8, minutes: 10 }, T0 + min(31));
  check("a live lease still counts at minute 29", early.ok === false && early.code === "over_budget");
  check("an expired lease no longer counts at minute 31", late.ok === true, JSON.stringify(late));
  const gone = sweep(L, T0 + min(31));
  check("sweep reports what it dropped", gone.length === 1 && gone[0].resource === "carol-mut-1", JSON.stringify(gone));
}

// ── renewal re-checks the budget without counting itself twice ─────────────
{
  const L = newLedger(BUDGETS, { foreman: FOREMAN });
  claim(L, "carol", { resource: "carol-mut-1", box: "boxa", cap_gib: 10, minutes: 60 });
  claim(L, "dave", { resource: "dave-build", box: "boxa", cap_gib: 4, minutes: 60 });
  const same = claim(L, "carol", { resource: "carol-mut-1", box: "boxa", cap_gib: 10, minutes: 60 }, T0 + min(5));
  const grow = claim(L, "carol", { resource: "carol-mut-1", box: "boxa", cap_gib: 13, minutes: 60 }, T0 + min(6));
  check("renewing at the same cap is granted (own cap not double-counted)", same.ok === true, JSON.stringify(same));
  check("renewing to a cap that no longer fits is refused (4+13 > 16)", grow.ok === false && grow.code === "over_budget", JSON.stringify(grow));
  check("a refused renewal leaves the old lease intact", view(L, T0 + min(6)).boxes.boxa.in_use_gib === 14);
}

// ── the shape of a budgeted claim ──────────────────────────────────────────
{
  const L = newLedger(BUDGETS, { foreman: FOREMAN });
  const cases = [
    ["a box with no budget row", { resource: "x-1", box: "boxc", cap_gib: 1, minutes: 5 }, "unknown_box"],
    ["a cap on a budgeted box is required", { resource: "x-2", box: "boxa", minutes: 5 }, "cap_required"],
    ["minutes on a budgeted box are required", { resource: "x-3", box: "boxa", cap_gib: 1 }, "minutes_required"],
    ["a negative cap", { resource: "x-4", box: "boxa", cap_gib: -1, minutes: 5 }, "bad_cap"],
    ["a cap that is not a number", { resource: "x-5", box: "boxa", cap_gib: "8g", minutes: 5 }, "bad_cap"],
    ["zero minutes", { resource: "x-6", box: "boxa", cap_gib: 1, minutes: 0 }, "bad_minutes"],
    ["a lease longer than the box allows", { resource: "x-7", box: "boxa", cap_gib: 1, minutes: 1441 }, "bad_minutes"],
    ["a cap with no box", { resource: "x-8", cap_gib: 4, minutes: 5 }, "cap_without_box"],
    ["no resource", { box: "boxa", cap_gib: 1, minutes: 5 }, "resource_required"],
  ];
  for (const [label, req, code] of cases) {
    const d = claim(L, "probe", req);
    check(`refused: ${label}`, d.ok === false && d.code === code, JSON.stringify(d));
  }
  check("no refusal left a lease behind", Object.keys(view(L, T0).leases).length === 0);
  const malformed = claim(L, "probe", { resource: "x-8", cap_gib: 4, minutes: 5 });
  check("a malformed claim wakes nobody (route null)", malformed.code === "cap_without_box" && malformed.route === null, JSON.stringify(malformed));
  const unknown = claim(L, "probe", { resource: "x-1", box: "boxc", cap_gib: 1, minutes: 5 });
  check("an unknown box routes to the foreman", unknown.route === "foreman", JSON.stringify(unknown));
}

// ── a closed box refuses everything and routes ─────────────────────────────
{
  const L = newLedger(BUDGETS, { foreman: FOREMAN });
  const d = claim(L, "heidi", { resource: "heidi-judge", box: "boxb", cap_gib: 4, minutes: 30 });
  check("boxb refuses until its monitor reports", d.ok === false && d.code === "box_closed", JSON.stringify(d));
  check("and routes to the foreman with the reason", d.route === "foreman" && /monitor/.test(d.reason), JSON.stringify(d));
}

// ── a held resource is refused even when the budget has room ───────────────
{
  const L = newLedger(BUDGETS, { foreman: FOREMAN });
  claim(L, "carol", { resource: "boxa-gpu", box: "boxa", cap_gib: 0, minutes: 120 });
  const d = claim(L, "grace", { resource: "boxa-gpu", box: "boxa", cap_gib: 0, minutes: 30 });
  check("one holder per card", d.ok === false && d.code === "held" && d.held_by === "carol", JSON.stringify(d));
  check("a held card wakes nobody (route null)", d.route === null, JSON.stringify(d));
}

// ── an old-shape renewal keeps the lease's box, cap and minutes (threadchip #8833 A) ──
// Every running shim sends only {resource}. A holder renewing that way must not
// turn an 8 GiB, 60-minute lease into an unbudgeted 15-minute one: its cap would
// stop counting and the job would lose its lease at minute 20.
{
  const L = newLedger(BUDGETS, { foreman: FOREMAN });
  claim(L, "carol", { resource: "carol-mut-1", box: "boxa", cap_gib: 8, minutes: 60 }, T0);
  const ren = claim(L, "carol", { resource: "carol-mut-1" }, T0 + min(5));
  check("an old-shape renewal of a budgeted lease is granted", ren.ok === true, JSON.stringify(ren));
  check("and keeps its box, cap and minutes", ren.ok && ren.record.box === "boxa" && ren.record.cap_gib === 8 && ren.record.minutes === 60, JSON.stringify(ren));
  check("and runs from the renewal (T0+65)", ren.ok && ren.record.expires === new Date(T0 + min(65)).toISOString(), ren.ok && ren.record.expires);
  check("its cap still counts", view(L, T0 + min(5)).boxes.boxa.in_use_gib === 8, JSON.stringify(view(L, T0 + min(5)).boxes.boxa));
  const f = claim(L, "frank", { resource: "frank-doc", box: "boxa", cap_gib: 9, minutes: 10 }, T0 + min(6));
  check("so the budget still refuses past it (8+9 > 16)", f.ok === false && f.code === "over_budget", JSON.stringify(f));
  sweep(L, T0 + min(21));
  const g = claim(L, "grace", { resource: "carol-mut-1" }, T0 + min(21));
  check("and the lease is still held at minute 21", g.ok === false && g.code === "held" && g.held_by === "carol", JSON.stringify(g));
}

// ── the budget fails closed (threadchip #8833 B) ───────────────────────────
{
  const odd = {
    ...BUDGETS,
    boxf: { floor_gib: 8, route: "s" },
    boxg: { mem_gib: "16", route: "s" },
    boxh: { mem_gib: -4, route: "s" },
    boxi: "not a row",
  };
  const L = newLedger(odd, { foreman: FOREMAN });
  for (const box of ["boxf", "boxg", "boxh", "boxi"]) {
    const d = claim(L, "probe", { resource: `p-${box}`, box, cap_gib: 1000, minutes: 5 });
    check(`a row without a usable mem_gib refuses (${box})`, d.ok === false && d.code === "bad_budget" && d.route === FOREMAN, JSON.stringify(d));
  }
  for (const box of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
    const d = claim(L, "probe", { resource: `p-${box}`, box, cap_gib: 1000, minutes: 5 });
    check(`a box name on Object.prototype is unknown (${box})`, d.ok === false && d.code === "unknown_box", JSON.stringify(d));
  }
  const parsed = newLedger(JSON.parse('{"__proto__": {"mem_gib": 999}, "boxa": {"mem_gib": 16}}'), { foreman: FOREMAN });
  const pp = claim(parsed, "probe", { resource: "p-pp", box: "__proto__", cap_gib: 500, minutes: 5 });
  check("a JSON row named __proto__ is not a budget", pp.ok === false, JSON.stringify(pp));
  const v = view(L, T0);
  check("view marks an unusable row instead of showing a free figure", v.boxes.boxf?.invalid && v.boxes.boxf.free_gib === undefined, JSON.stringify(v.boxes.boxf));
  check("no refusal above left a lease", Object.keys(v.leases).length === 0);
}

// ── replay: the ledger rebuilt from its own records is the same ledger ──────
{
  const L = newLedger(BUDGETS, { foreman: FOREMAN });
  const log = [];
  const step = (from, req, now) => {
    const d = decide(L, { from, ...req }, now);
    if (d.ok) { apply(L, d.record); log.push(JSON.parse(JSON.stringify(d.record))); }
  };
  step("carol", { resource: "carol-mut-1", box: "boxa", cap_gib: 8, minutes: 60 }, T0);
  step("dave", { resource: "dave-build", box: "boxa", cap_gib: 6, minutes: 30 }, T0 + min(1));
  step("alice", { resource: ":8080" }, T0 + min(2));
  step("dave", { resource: "dave-build", release: true }, T0 + min(3));
  step("carol", { resource: "carol-mut-1", box: "boxa", cap_gib: 8, minutes: 90 }, T0 + min(4));
  // the archive also holds every ordinary message; replay must skip them
  const archive = [{ id: 1, from: "x", to: null, text: "hello", ts: new Date(T0).toISOString() }, ...log];
  const R = replay(BUDGETS, archive, { foreman: FOREMAN });
  const at = T0 + min(5);
  check("replay rebuilds the same leases", JSON.stringify(view(R, at)) === JSON.stringify(view(L, at)),
    `\n   live   ${JSON.stringify(view(L, at))}\n   replay ${JSON.stringify(view(R, at))}`);
  check("replay keeps the renewed expiry", view(R, at).leases["carol-mut-1"]?.expires === new Date(T0 + min(94)).toISOString(),
    JSON.stringify(view(R, at).leases["carol-mut-1"]));
  const after = decide(R, { from: "frank", resource: "frank-doc", box: "boxa", cap_gib: 9, minutes: 10 }, at);
  check("a replayed ledger refuses what the live one would (8+9 > 16)", after.ok === false && after.code === "over_budget");
}

// ── a box that seats use without asking: limits per claim, blocked times, and a lease that ran out ──
const SELF = {
  boxs: { mem_gib: 80, max_minutes: 1440, route: "keeper", each: { minutes: 180, cap_gib: 40 }, blocked: ["03:25-05:10", "23:30-00:30"], until_released: true },
  boxa: BUDGETS.boxa,
};
const NOON = Date.parse("2026-10-16T12:00:00Z");
const at = (hhmm) => Date.parse(`2026-10-16T${hhmm}:00Z`);
const job = (cap_gib, minutes, more = {}) => ({ resource: "ann-job", box: "boxs", cap_gib, minutes, ...more });
{
  const L = newLedger(SELF, { foreman: FOREMAN });
  const long = claim(L, "ann", job(8, 181), NOON);
  check("each.minutes: 181 of 180 is refused and goes to the foreman", !long.ok && long.code === "over_limit" && long.route === FOREMAN, JSON.stringify(long));
  const big = claim(L, "ann", job(41, 60), NOON);
  check("each.cap_gib: 41 of 40 is refused", !big.ok && big.code === "over_limit", JSON.stringify(big));
  check("exactly both limits is granted", claim(L, "ann", job(40, 180), NOON).ok);
  const more = claim(L, "ann", job(40, 61), NOON + min(120));
  check("a renewal counts from the first start: 61 at minute 120 is refused, and says 60 are left", !more.ok && more.code === "over_limit" && /60 /.test(more.reason), JSON.stringify(more));
  check("60 at minute 120 is granted", claim(L, "ann", job(40, 60), NOON + min(120)).ok);
  const bare = claim(L, "ann", { resource: "ann-job" }, NOON + min(130));
  check("the short form gets no more time either", !bare.ok && bare.code === "over_limit", JSON.stringify(bare));
  const yes = claim(L, "ann", job(40, 600, { approved: "#123" }), NOON + min(120));
  check("a claim that names its approval passes the limits, and the record keeps the word", yes.ok && yes.record.approved === "#123", JSON.stringify(yes));
  check("the roster shows it", view(L, NOON + min(121)).leases["ann-job"].approved === "#123");
  check("its short renewal keeps it", claim(L, "ann", { resource: "ann-job" }, NOON + min(200)).ok);
  const said = claim(L, "ann", job(40, 600), NOON + min(200));
  check("a full renewal has to name it again", !said.ok && said.code === "over_limit", JSON.stringify(said));
  for (const approved of ["", "  ", 7, true, {}, "x".repeat(201)]) {
    const d = claim(L, "bob", { resource: "bob-job", box: "boxs", cap_gib: 1, minutes: 600, approved }, NOON);
    check(`an approval that says nothing is refused (${JSON.stringify(approved).slice(0, 12)})`, !d.ok && d.code === "bad_approved", JSON.stringify(d));
  }
  const over = claim(L, "bob", { resource: "bob-job", box: "boxs", cap_gib: 41, minutes: 60, approved: "#124" }, NOON + min(201));
  check("an approval does not get past the budget (40+41 > 80)", !over.ok && over.code === "over_budget", JSON.stringify(over));
  const max = claim(L, "bob", { resource: "bob-job", box: "boxs", cap_gib: 1, minutes: 1441, approved: "#124" }, NOON);
  check("nor past max_minutes", !max.ok && max.code === "bad_minutes", JSON.stringify(max));
}
{
  for (const [from, minutes, ok] of [["01:30", 180, false], ["01:30", 115, true], ["01:30", 116, false], ["04:00", 5, false], ["05:09", 1, false], ["05:10", 180, true],
    ["22:00", 90, true], ["22:00", 91, false], ["23:59", 1, false], ["00:10", 5, false], ["00:30", 175, true]]) {
    const d = claim(newLedger(SELF, { foreman: FOREMAN }), "ann", job(1, minutes), at(from));
    check(`blocked times: ${minutes} minutes from ${from} ${ok ? "granted" : "refused"}`, ok ? d.ok : d.code === "blocked_time" && d.route === null, JSON.stringify(d));
  }
  const d = claim(newLedger(SELF, { foreman: FOREMAN }), "ann", job(1, 180), at("01:30"));
  check("the refusal says how long would still fit", /115 minutes/.test(d.reason), d.reason);
  const two = claim(newLedger({ boxs: { ...SELF.boxs, blocked: ["02:30-02:40", "01:45-02:00", "02:10-02:20"] } }, { foreman: FOREMAN }), "ann", job(1, 180), at("01:30"));
  check("of several blocked times the first one counts, whatever their order", /15 minutes/.test(two.reason), two.reason);
  check("an approved job may run through a blocked time", claim(newLedger(SELF, { foreman: FOREMAN }), "ann", job(1, 180, { approved: "T1" }), at("01:30")).ok);
}
{
  const L = newLedger(SELF, { foreman: FOREMAN });
  claim(L, "ann", job(40, 30), NOON);
  claim(L, "bob", { resource: "bob-card", box: "boxs", cap_gib: 0, minutes: 30 }, NOON);
  claim(L, "bob", { resource: "bob-old", box: "boxa", cap_gib: 5, minutes: 30 }, NOON);
  const later = NOON + min(31);
  check("until_released: sweep drops the others and leaves the overdue job", JSON.stringify(sweep(L, later).map((g) => g.resource).sort()) === '["bob-card","bob-old"]');
  const v = view(L, later);
  check("a lease that ran out still counts", v.boxes.boxs.in_use_gib === 40 && v.boxes.boxs.free_gib === 40, JSON.stringify(v.boxes.boxs));
  check("and is shown as overdue", v.leases["ann-job"]?.overdue === true, JSON.stringify(v.leases));
  const cat = claim(L, "cat", { resource: "cat-job", box: "boxs", cap_gib: 40, minutes: 10 }, later);
  const dan = claim(L, "dan", { resource: "dan-job", box: "boxs", cap_gib: 1, minutes: 10 }, later);
  check("a job that fits beside it is granted, the next one is refused", cat.ok && dan.code === "over_budget", JSON.stringify([cat, dan]));
  check("the refusal names the overdue one", dan.holders?.find((h) => h.resource === "ann-job")?.overdue === true && /overdue/.test(dan.reason), JSON.stringify(dan));
  const same = claim(L, "dan", job(1, 10), later);
  check("its name is still taken", same.code === "held" && same.held_by === "ann", JSON.stringify(same));
  check("a stranger cannot release it", claim(L, "dan", { resource: "ann-job", release: true }, later).code === "not_holder");
  check("the keeper cannot release a job whose time is not up", claim(L, "keeper", { resource: "cat-job", release: true }, later).code === "not_holder");
  const log = [];
  const rel = decide(L, { from: "keeper", resource: "ann-job", release: true }, later);
  check("the keeper releases it after a look", rel.ok === true && rel.record.of === "ann", JSON.stringify(rel));
  apply(L, rel.record);
  check("and the room is back", view(L, later).boxes.boxs.in_use_gib === 40 && !view(L, later).leases["ann-job"], JSON.stringify(view(L, later)));
  claim(L, "ann", job(1, 10), later);
  const f = claim(L, "foreman", { resource: "ann-job", release: true }, later + min(11));
  check("the foreman may do it too", f.ok && f.record.of === "ann", JSON.stringify(f));
}
{
  const L = newLedger(SELF, { foreman: FOREMAN });
  claim(L, "ann", job(8, 170), NOON);
  const d = claim(L, "ann", job(8, 10), NOON + min(175));
  check("an overdue job renews only inside its limit (10 at minute 175 of 180)", !d.ok && d.code === "over_limit", JSON.stringify(d));
  check("5 more minutes are inside", claim(L, "ann", job(8, 5), NOON + min(175)).ok);
  check("the holder releases its own overdue job", claim(L, "ann", { resource: "ann-job", release: true }, NOON + min(190)).ok && !view(L, NOON + min(190)).leases["ann-job"]);
}
{
  // the ledger is rebuilt from the archive: an overdue job must come back, and old records from before the rule must not
  const old = { kind: "claim", from: "ann", resource: "ann-old", box: "boxs", cap_gib: 30, minutes: 10, since: new Date(NOON).toISOString(), expires: new Date(NOON + min(10)).toISOString() };
  const L = newLedger(SELF, { foreman: FOREMAN });
  const a = claim(L, "ann", job(20, 10), NOON), b = claim(L, "bob", { resource: "bob-job", box: "boxs", cap_gib: 9, minutes: 10 }, NOON);
  const rel = claim(L, "keeper", { resource: "bob-job", release: true }, NOON + min(20));
  const R = replay(SELF, JSON.parse(JSON.stringify([old, a.record, b.record, rel.record])), { foreman: FOREMAN });
  sweep(R, NOON + min(60));
  check("replay: the overdue job is back, the released one and the one from before the rule are not",
    JSON.stringify(Object.keys(view(R, NOON + min(60)).leases)) === '["ann-job"]' && view(R, NOON + min(60)).boxes.boxs.in_use_gib === 20, JSON.stringify(view(R, NOON + min(60))));
}
{
  const L = newLedger(SELF, { foreman: FOREMAN });
  claim(L, "ann", job(40, 60), NOON);
  const less = claim(L, "ann", job(30, 60), NOON + min(1));
  check("the same name with less memory is refused: a second job, or a renewal that hides some", !less.ok && less.code === "cap_lowered" && /approv/.test(less.reason), JSON.stringify(less));
  const away = claim(L, "ann", { ...job(8, 60), box: "boxa", cap_gib: 40 }, NOON + min(1));
  const away2 = claim(L, "ann", { resource: "ann-job", box: "boxa", cap_gib: 12, minutes: 60 }, NOON + min(1));
  check("nor can the same name move to another box", !away.ok && !away2.ok && away2.code === "cap_lowered", JSON.stringify([away, away2]));
  check("and nothing changed", view(L, NOON + min(1)).boxes.boxs.in_use_gib === 40);
  const said = decide(L, { from: "ann", ...job(30, 60, { approved: "#125" }) }, NOON + min(1));
  check("with its approval it may be less", said.ok && said.record.cap_gib === 30 && said.record.since === new Date(NOON).toISOString(), JSON.stringify(said));
  const moved = claim(L, "ann", { ...job(40, 60), box: "boxa", cap_gib: 12, approved: "#125" }, NOON + min(1));
  check("an approval does not move it to another box", moved.code === "cap_lowered", JSON.stringify(moved));
  check("released first, it may be less", claim(L, "ann", { resource: "ann-job", release: true }, NOON + min(2)).ok && claim(L, "ann", job(30, 60), NOON + min(2)).ok);
  L.budgets = { ...SELF, boxs: { ...SELF.boxs, closed: "storm" } };
  const v = view(L, NOON + min(3)).boxes.boxs;
  check("a closed box still shows what runs there", v.closed === "storm" && v.in_use_gib === 30, JSON.stringify(v));
}
{
  const L = newLedger({ boxs: SELF.boxs, boxa: { ...SELF.boxs, blocked: [] } }, { foreman: FOREMAN });
  claim(L, "ann", job(20, 60), NOON);
  const d = claim(L, "ann", job(20, 60, { box: "boxa" }), NOON + min(1));
  claim(L, "bob", { resource: "bob-port" }, NOON);
  check("a short claim may become one that counts", claim(L, "bob", { resource: "bob-port", box: "boxa", cap_gib: 4, minutes: 5 }, NOON + min(1)).ok);
  check("not even with the same memory", !d.ok && d.code === "cap_lowered" && view(L, NOON + min(1)).boxes.boxs.in_use_gib === 20, JSON.stringify(d));
}
{
  for (const [label, bad] of [["blocked is not a list", { blocked: "03:25-05:10" }], ["a time that is none", { blocked: ["25:00-26:00"] }], ["half a time", { blocked: ["03:25"] }],
    ["a time as a number", { blocked: [325] }], ["an empty stretch", { blocked: ["03:25-03:25"] }], ["each is not an object", { each: 180 }], ["each.minutes as text", { each: { minutes: "180" } }],
    ["each.minutes 0", { each: { minutes: 0 } }], ["each.cap_gib below 0", { each: { cap_gib: -1 } }], ["a name in each nobody knows", { each: { minute: 180 } }], ["until_released as text", { until_released: "yes" }]]) {
    const L = newLedger({ boxs: { ...SELF.boxs, ...bad } }, { foreman: FOREMAN });
    const d = claim(L, "ann", job(1, 5, { approved: "T1" }), NOON);
    check(`a rule that cannot be read refuses the box: ${label}`, !d.ok && d.code === "bad_budget" && !!view(L, NOON).boxes.boxs.invalid, JSON.stringify(d));
  }
}
{
  // a box without rules of its own: a standing claim is lowered as its builds end, and that stays allowed
  const off = { "no keys": {}, "keys that switch nothing on": { each: {}, blocked: [], until_released: false } };
  for (const [label, more] of Object.entries(off)) {
    const L = newLedger({ boxa: { ...BUDGETS.boxa, ...more }, boxs: SELF.boxs }, { foreman: FOREMAN });
    const ask = (cap_gib, x = {}) => claim(L, "ann", { resource: "ann-stand", box: "boxa", cap_gib, minutes: 600, ...x }, NOON + min(1));
    ask(14);
    check(`${label}: a claim may be lowered, and the sum follows`, ask(5).ok && view(L, NOON + min(1)).boxes.boxa.in_use_gib === 5, JSON.stringify(view(L, NOON + min(1))));
    check(`${label}: but not moved to another box`, ask(5, { box: "boxs", minutes: 60 }).code === "cap_lowered");
    check(`${label}: down to nothing is allowed too`, ask(0).ok && view(L, NOON + min(1)).boxes.boxa.in_use_gib === 0);
    check(`${label}: the roster shows no rule on`, JSON.stringify(view(L, NOON).boxes.boxa.rules) === "{}", JSON.stringify(view(L, NOON).boxes.boxa));
  }
  for (const [key, value] of Object.entries({ each: { minutes: 600 }, blocked: ["03:25-05:10"], until_released: true })) {
    const L = newLedger({ boxa: { ...BUDGETS.boxa, [key]: value } }, { foreman: FOREMAN });
    claim(L, "ann", { resource: "ann-stand", box: "boxa", cap_gib: 14, minutes: 60 }, NOON);
    const d = claim(L, "ann", { resource: "ann-stand", box: "boxa", cap_gib: 5, minutes: 60 }, NOON + min(1));
    check(`${key} alone is a rule: lowering needs an approval`, d.code === "cap_lowered", JSON.stringify(d));
    check(`${key} alone is on the roster as it stands in the row`, JSON.stringify(view(L, NOON).boxes.boxa.rules) === JSON.stringify({ [key]: value }), JSON.stringify(view(L, NOON).boxes.boxa));
  }
  const shut = view(newLedger({ boxs: { ...SELF.boxs, closed: "storm" } }), NOON).boxes.boxs;
  check("a closed box shows its rules too", shut.closed === "storm" && shut.rules?.until_released === true, JSON.stringify(shut));
}
{
  // a rule under a wrong name would simply be off, and nobody would see it
  for (const [key, value] of [["blocks", ["03:25-05:10"]], ["untilReleased", true], ["eachs", { minutes: 180 }], ["Blocked", []], ["mem_gb", 80], ["constructor", 1]]) {
    const L = newLedger({ boxs: { mem_gib: 80, [key]: value } }, { foreman: FOREMAN });
    const d = claim(L, "ann", job(1, 5, { approved: "T1" }), NOON);
    check(`a key nobody knows refuses the box and is named: ${key}`, d.code === "bad_budget" && d.reason.includes(`"${key}"`) && !!view(L, NOON).boxes.boxs.invalid?.includes(`"${key}"`), JSON.stringify(d));
  }
  const notes = { note: "ask before noon", floor_gib: 6, closed_by: "keeper", closed_at: "2026-10-16T11:00Z", ran_at_close: [] };
  for (const [key, value] of Object.entries(notes)) {
    const d = claim(newLedger({ boxs: { ...SELF.boxs, [key]: value } }, { foreman: FOREMAN }), "ann", job(1, 5), NOON);
    check(`a remark in the row does not shut the box: ${key}`, d.ok, JSON.stringify(d));
  }
  const shut = claim(newLedger({ boxs: { closed: "storm", blocks: 1 } }, { foreman: FOREMAN }), "ann", job(1, 5), NOON);
  check("a closed box says that it is closed, whatever else its row says", shut.code === "box_closed", JSON.stringify(shut));
}
{
  // a daily name nobody released
  const L = newLedger(SELF, { foreman: FOREMAN });
  claim(L, "ann", job(4, 60), NOON);
  const day = claim(L, "ann", job(4, 60), NOON + min(1440));
  check("a name with no minutes left says: release it first", day.code === "over_limit" && /0 are left/.test(day.reason) && /release it first/.test(day.reason), JSON.stringify(day));
  const some = claim(L, "ann", job(4, 180), NOON + min(30));
  check("with minutes left it does not", some.code === "over_limit" && !/release it/.test(some.reason), JSON.stringify(some));
  const fresh = claim(L, "bob", { resource: "bob-new", box: "boxs", cap_gib: 1, minutes: 181 }, NOON);
  check("nor on a first claim", fresh.code === "over_limit" && !/release it/.test(fresh.reason), JSON.stringify(fresh));
}

console.log(fails ? `\n${fails} FAILURE(S)` : "\nALL GREEN — ledger: budgets, leases, limits per claim, refusals, replay.");
process.exit(fails ? 1 : 0);
