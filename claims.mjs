/* claims.mjs — the claims ledger: leases on shared things, budgets per box.
 *
 * Pure: no clock, no disk, no network. The hub passes `now` in, writes the
 * records this returns to the archive, and rebuilds the ledger from the
 * archive on start, so a restart cannot forget a running 8 GiB job and grant
 * past the budget. (Claims were ephemeral by design until 2026-10-16; that
 * was right for a 15-minute lock on a test file and wrong for a budget.)
 *
 * Two kinds of claim share one table:
 *   - the old shape, {resource}: an exclusive 15-minute lease, no box, no cap.
 *     Every running shim sends this until it restarts, so it stays accepted.
 *   - the budgeted shape, {resource, box, cap_gib, minutes}: also exclusive on
 *     the resource, and the sum of live caps on the box stays at or under the
 *     box's budget.
 *
 * A budget row is either {mem_gib, max_minutes, route} or {closed, route}: a
 * closed box refuses every budgeted claim with its reason (a box whose monitor
 * has not reported). `route` names who a refusal should reach; a refusal with
 * no box to route by goes to the foreman the hub names.
 *
 * A row may carry three more rules, for a box that seats use without asking
 * first (docs/ledger.md, "Limits per claim"):
 *   each: {minutes, cap_gib}      the most one claim gets, minutes counted from its first start
 *   blocked: ["03:25-05:10"]      daily times (UTC) no claim may reach into
 *   until_released: true          a lease with a cap that ran out keeps counting until it is released:
 *                                 the hub cannot see whether the job has ended
 * A claim that names its approval (`approved`) passes the first two.
 * With any of the three on, a holder needs an approval to lower its own claim; without them it may, as before.
 * A key nobody knows makes the row unusable: a rule under a wrong name would be off without a word.
 */

export const OLD_SHAPE_MINUTES = 15;
export function newLedger(budgets, { foreman = null } = {}) {
  return { budgets: budgets || {}, foreman, leases: new Map() };
}

const iso = (ms) => new Date(ms).toISOString();
const live = (lease, now) => Date.parse(lease.expires) > now;
/** Does a lease still hold its name and its cap? A live one does, and so does one that waits to be released. */
const counts = (lease, now) => live(lease, now) || lease.keeps === true;

/** Sum of live caps on a box, optionally leaving one resource out (a renewal
 *  re-checks without counting itself twice). */
function inUse(L, box, now, except = null) {
  let gib = 0;
  const holders = [];
  for (const [r, l] of L.leases) {
    if (l.box !== box || r === except || !counts(l, now) || l.cap_gib == null) continue;
    gib += l.cap_gib;
    holders.push({ resource: r, by: l.by, cap_gib: l.cap_gib, expires: l.expires, ...(live(l, now) ? {} : { overdue: true }) });
  }
  return { gib, holders };
}

const refuse = (code, reason, route, extra = {}) => ({ ok: false, code, reason, route, ...extra });

const BOX_NAME = /^[a-z0-9][a-z0-9_.-]*$/i;

/** The box's own row, or null. A plain object inherits names like
 *  `constructor`, and JSON.parse makes `__proto__` an own key, so a row
 *  counts only when it is the table's own and the name is a plain one. */
function rowFor(L, box) {
  if (!BOX_NAME.test(box) || !Object.hasOwn(L.budgets, box)) return null;
  return L.budgets[box];
}

const DAY = 86_400_000;
/** "03:25-05:10" as [start, end] in ms of the day; the end is past midnight when it is not after the start. Null: unreadable. */
function stretch(text) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(typeof text === "string" ? text : "");
  if (!m) return null;
  const [a, b] = [(m[1] * 60 + +m[2]) * 60_000, (m[3] * 60 + +m[4]) * 60_000];
  return a === b ? null : [a, b > a ? b : b + DAY];
}

/** The first blocked time that [from, until) touches: {text, start}, or null. */
function blockedBy(row, from, until) {
  let first = null;
  for (const text of row.blocked || []) {
    const [a, b] = stretch(text);
    for (let day = Math.floor(from / DAY) * DAY - DAY; day < until; day += DAY)
      if (from < day + b && until > day + a && (!first || day + a < first.start)) first = { text, start: day + a };
  }
  return first;
}

const RULES = ["each", "blocked", "until_released"];
/** What a row may carry. The second line is read by nobody here: remarks, and marks a tool leaves when it closes a box. */
const KEYS = new Set(["mem_gib", "max_minutes", "route", "closed", ...RULES,
  "note", "floor_gib", "closed_by", "closed_at", "ran_at_close"]);

/** The rules that are on in a row, as they stand in it. An empty list, an empty object and `false` switch nothing on. */
function rulesOf(row) {
  const on = (v) => (v && typeof v === "object" ? Object.keys(v).length > 0 : !!v);
  return Object.fromEntries(RULES.filter((k) => on(row[k])).map((k) => [k, row[k]]));
}

/** Why a row cannot grant, or null when it can. A row with no usable
 *  mem_gib refuses: `cap > undefined` is false, so it would grant anything. */
function rowProblem(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return "the row is not an object";
  if (row.closed) return null;
  const unknown = Object.keys(row).filter((k) => !KEYS.has(k));
  if (unknown.length) return `it has a key nobody knows: ${unknown.map((k) => JSON.stringify(k)).join(", ")}`;
  if (!Number.isFinite(row.mem_gib) || row.mem_gib < 0)
    return `mem_gib must be a number of GiB, 0 or more (got ${JSON.stringify(row.mem_gib)})`;
  if (row.blocked !== undefined && !(Array.isArray(row.blocked) && row.blocked.every(stretch)))
    return `blocked must be a list of daily times like "03:25-05:10", UTC (got ${JSON.stringify(row.blocked)})`;
  if (row.each !== undefined) {
    const e = row.each;
    const good = e && typeof e === "object" && !Array.isArray(e) && Object.keys(e).every((k) => k === "minutes" || k === "cap_gib") &&
      Object.values(e).every(Number.isFinite) && !(e.minutes <= 0) && !(e.cap_gib < 0);
    if (!good) return `each must be {minutes, cap_gib}, numbers above 0 (got ${JSON.stringify(e)})`;
  }
  if (row.until_released !== undefined && typeof row.until_released !== "boolean")
    return `until_released must be true or false (got ${JSON.stringify(row.until_released)})`;
  return null;
}

/** Decide a request without changing anything. A grant carries the record to
 *  archive and then apply(); a refusal carries why, and who it should reach. */
export function decide(L, req, now) {
  const from = String(req.from || "");
  const resource = String(req.resource ?? "").trim();
  if (!resource) return refuse("resource_required", "resource required", null);

  const held = L.leases.get(resource);
  const heldLive = held && counts(held, now) ? held : null;

  if (req.release) {
    if (heldLive && heldLive.by !== from) {
      // Whoever keeps the box ends a lease that ran out, after a look at the box; never one whose time is not up.
      const keeper = from === L.foreman || from === rowFor(L, String(heldLive.box))?.route;
      if (live(heldLive, now) || !keeper)
        return refuse("not_holder", `held by ${heldLive.by}, not you`, null, { held_by: heldLive.by });
      return { ok: true, record: { kind: "release", from, resource, of: heldLive.by, at: iso(now) } };
    }
    return { ok: true, record: { kind: "release", from, resource, at: iso(now) } };
  }

  // A holder renewing with the old shape (every running shim sends only
  // `resource`) keeps its lease's box, cap and minutes. Without this the
  // renewal would turn a budgeted lease into an unbudgeted 15-minute one.
  const bare = req.box == null && req.cap_gib == null && req.minutes == null;
  if (bare && heldLive && heldLive.by === from && heldLive.box != null)
    req = { ...req, box: heldLive.box, cap_gib: heldLive.cap_gib, minutes: heldLive.minutes, approved: req.approved ?? heldLive.approved };
  const budgeted = !bare || req.box != null;
  let box = null, cap = null, minutes = OLD_SHAPE_MINUTES, route = null, approved = null, keeps = false;

  if (budgeted) {
    if (req.box == null) return refuse("cap_without_box", "a cap or a lease length needs a box", null); // malformed: the claimant fixes its call
    box = String(req.box);
    const row = rowFor(L, box);
    if (!row) return refuse("unknown_box", `no budget for box ${box}`, L.foreman);
    const problem = rowProblem(row);
    if (problem) return refuse("bad_budget", `${box}'s budget row is unusable: ${problem}`, L.foreman, { box });
    route = row.route || L.foreman;
    if (row.closed) return refuse("box_closed", String(row.closed), route, { box });
    if (req.cap_gib == null) return refuse("cap_required", `a claim on ${box} names its cap in GiB`, route);
    if (typeof req.cap_gib !== "number" || !Number.isFinite(req.cap_gib) || req.cap_gib < 0)
      return refuse("bad_cap", `cap_gib must be a number of GiB, 0 or more (got ${JSON.stringify(req.cap_gib)})`, route);
    if (req.minutes == null) return refuse("minutes_required", `a claim on ${box} names its expected minutes`, route);
    const max = row.max_minutes ?? 1440;
    if (typeof req.minutes !== "number" || !Number.isFinite(req.minutes) || req.minutes <= 0 || req.minutes > max)
      return refuse("bad_minutes", `minutes must be more than 0 and at most ${max} on ${box} (got ${JSON.stringify(req.minutes)})`, route);
    cap = req.cap_gib;
    minutes = req.minutes;
    if (req.approved != null) {
      if (typeof req.approved !== "string" || !req.approved.trim() || req.approved.length > 200)
        return refuse("bad_approved", "approved names who said yes and where, in 1 to 200 characters", null);
      approved = req.approved.trim();
    }
    if (!approved) {
      const each = row.each || {};
      if (cap > each.cap_gib) return refuse("over_limit", `one claim on ${box} gets at most ${each.cap_gib} GiB without an approval (got ${cap})`, L.foreman, { box });
      const ran = heldLive && heldLive.by === from ? (now - Date.parse(heldLive.since)) / 60_000 : 0;
      if (ran + minutes > each.minutes) {
        const left = Math.max(0, Math.floor(each.minutes - ran));
        return refuse("over_limit", `one claim on ${box} gets at most ${each.minutes} minutes from its first start without an approval; ` +
          `${left} are left (got ${minutes})` + (left ? "" : "; release it first if that job has ended"), L.foreman, { box });
      }
      const hit = blockedBy(row, now, now + minutes * 60_000);
      if (hit)
        return refuse("blocked_time", `${box} is not lent ${hit.text} UTC; ` + (hit.start > now
          ? `at most ${Math.floor((hit.start - now) / 60_000)} minutes fit before it` : "ask again when it is over"), null, { box });
    }
    keeps = row.until_released === true && cap > 0;
  }

  if (heldLive && heldLive.by !== from)
    // held and over_budget wake nobody: the claimant has what it needs to retry (docs §5)
    return refuse("held", `${resource} is held by ${heldLive.by}`, null, {
      held_by: heldLive.by,
      since: heldLive.since,
      expires: heldLive.expires,
    });

  if (heldLive?.cap_gib > 0) {
    const yours = `${resource} is yours with ${heldLive.cap_gib} GiB on ${heldLive.box}, and asking again for`;
    const instead = "release it first if that job has ended, or give a second job a name of its own";
    if (heldLive.box !== box) return refuse("cap_lowered", `${yours} another box would hide that; ${instead}`, null);
    if (heldLive.cap_gib > cap && !approved && Object.keys(rulesOf(rowFor(L, box))).length)
      return refuse("cap_lowered", `${yours} less would hide that; ${instead}, or name its approval`, null);
  }

  if (box !== null) {
    const budget = rowFor(L, box).mem_gib;
    const use = inUse(L, box, now, resource);
    const overdue = use.holders.filter((h) => h.overdue).map((h) => h.resource);
    if (use.gib + cap > budget)
      return refuse("over_budget", `${box}: ${use.gib} GiB in use + ${cap} asked > ${budget} GiB budget` +
        (overdue.length ? `; overdue, counted until released: ${overdue.join(", ")}` : ""), null, {
        box,
        in_use_gib: use.gib,
        asked_gib: cap,
        budget_gib: budget,
        holders: use.holders,
      });
  }

  const since = heldLive ? heldLive.since : iso(now); // a renewal keeps when it began
  return {
    ok: true,
    record: {
      kind: "claim",
      from,
      resource,
      box,
      cap_gib: cap,
      minutes,
      ...(approved ? { approved } : {}),
      ...(keeps ? { keeps } : {}),
      since,
      expires: iso(now + minutes * 60_000), // and runs from the renewal
      at: iso(now),
    },
  };
}

/** Apply a granted record. The hub calls this after archiving it; replay()
 *  calls it for each record read back from the archive. */
export function apply(L, rec) {
  if (rec.kind === "claim") {
    L.leases.set(rec.resource, {
      by: rec.from,
      box: rec.box ?? null,
      cap_gib: rec.cap_gib ?? null,
      minutes: rec.minutes,
      ...(rec.approved ? { approved: rec.approved } : {}),
      ...(rec.keeps === true ? { keeps: true } : {}),
      since: rec.since,
      expires: rec.expires,
    });
  } else if (rec.kind === "release") {
    const l = L.leases.get(rec.resource);
    if (l && (l.by === rec.from || l.by === rec.of)) L.leases.delete(rec.resource);
  }
}

/** Drop expired leases, except those that count until released; return what was dropped (resource, by, box, cap). */
export function sweep(L, now) {
  const gone = [];
  for (const [r, l] of L.leases)
    if (!counts(l, now)) {
      L.leases.delete(r);
      gone.push({ resource: r, by: l.by, box: l.box, cap_gib: l.cap_gib, expires: l.expires });
    }
  return gone;
}

/** Rebuild from archive lines. Ordinary messages carry no ledger kind and are
 *  skipped; expired leases come back and are dropped by the next sweep, except
 *  those granted under until_released (`keeps` in the record). */
export function replay(budgets, records, opts = {}) {
  const L = newLedger(budgets, opts);
  for (const m of records) if (m && (m.kind === "claim" || m.kind === "release")) apply(L, m);
  return L;
}

/** What the roster shows: live leases, and per budgeted box its sum. */
export function view(L, now) {
  const leases = {};
  for (const [r, l] of [...L.leases].sort(([a], [b]) => (a < b ? -1 : 1)))
    if (counts(l, now)) leases[r] = { ...l, ...(live(l, now) ? {} : { overdue: true }) };
  const boxes = {};
  for (const box of Object.keys(L.budgets)) {
    const row = rowFor(L, box);
    if (!row) continue;
    const problem = rowProblem(row);
    if (problem) { boxes[box] = { invalid: problem }; continue; }
    const use = inUse(L, box, now);
    if (row.closed) { boxes[box] = { closed: row.closed, ...(use.holders.length ? { in_use_gib: use.gib } : {}), rules: rulesOf(row) }; continue; }
    boxes[box] = { budget_gib: row.mem_gib, in_use_gib: use.gib, free_gib: row.mem_gib - use.gib, rules: rulesOf(row) };
  }
  return { leases, boxes };
}
