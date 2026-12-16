#!/usr/bin/env node
// test-portal.mjs: tests for chillacks portal one-time sign-in, session revocation,
// hub-token isolation, CSRF/same-origin checks, and per-seat transcript pages (T293).
//   node test-portal.mjs
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createPortalServer, runCli } from "./portal.mjs";

const PORTAL_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "portal.mjs");
const SYMLINK_DIR_TYPE = process.platform === "win32" ? "junction" : "dir";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : `: ${detail}`}`);
};

const HUB_SECRET = "hub-secret-token-never-expose-9988776655";
const OTHER_SEAT_TOKEN = "other-seat-secret-token-never-expose-11223344";
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

// Minimal fake hub that records POSTs and serves /roster.
async function startFakeHub() {
  const posts = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/roster") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ members: ["owner", "local-seat"], channels: { work: ["owner", "local-seat"] }, claims: {} }));
      }
      if (req.method === "POST" && url.pathname === "/send") {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        posts.push({ path: url.pathname, token: req.headers["x-chillacks-token"], body });
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: true, id: 101 }));
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    posts,
    close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }),
  };
}

function seedSeatTranscripts(dir) {
  const seatDir = path.join(dir, "seats", "local-seat");
  const turnRel = "turns/2026-12-09/061500Z-chillacks-42.json";
  const turnFile = path.join(seatDir, turnRel);
  fs.mkdirSync(path.dirname(turnFile), { recursive: true });
  const rec = {
    v: 1,
    seat: "local-seat",
    turn: "chillacks-42",
    msg: { id: 42, from: "alice", to: "local-seat" },
    session: "chillacks-local-seat",
    started: "2026-12-09T06:14:55.000Z",
    ended: "2026-12-09T06:15:00.000Z",
    outcome: "settled",
    prompt: "[chillacks DM] from alice (msg #42):\nPlease inspect src/demo.mjs and fix the typo <script>alert('prompt')</script>.",
    steps: [
      { thought: "Checking src/demo.mjs first." },
      {
        tool: "read_file",
        call: "call-1",
        args: JSON.stringify({ path: "src/demo.mjs" }),
        result: "export const greeting = 'helo'; // <script>alert('tool')</script>\n",
        isError: false,
        ms: 12,
      },
      {
        tool: "edit_file",
        call: "call-2",
        args: JSON.stringify({ path: "src/demo.mjs", old_string: "helo", new_string: "hello" }),
        result: "--- a/src/demo.mjs\n+++ b/src/demo.mjs\n-export const greeting = 'helo';\n+export const greeting = 'hello';\n",
        isError: false,
        ms: 9,
      },
      { say: "Fixed the typo in src/demo.mjs (<script>alert(1)</script>)." },
    ],
    reply: "Fixed the typo in src/demo.mjs (<script>alert(1)</script>).",
  };
  fs.writeFileSync(turnFile, JSON.stringify(rec, null, 1));
  fs.appendFileSync(
    path.join(seatDir, "index.jsonl"),
    JSON.stringify({
      v: 1,
      file: turnRel,
      seat: "local-seat",
      turn: "chillacks-42",
      msg_id: 42,
      from: "alice",
      started: rec.started,
      ended: rec.ended,
      outcome: "settled",
      tools: 2,
      tool_errors: 0,
      reply: rec.reply,
    }) + "\n",
  );
  return { turnRel, rec };
}

function extractCookie(res) {
  const sc = res.headers.get("set-cookie") || "";
  const m = /^([^=]+=[^;]+)/.exec(sc);
  return { raw: sc, pair: m ? m[1] : "" };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chillacks-portal-test-"));
const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "chillacks-portal-outside-"));
const sepAuthDir = fs.mkdtempSync(path.join(os.tmpdir(), "chillacks-portal-auth-"));
const tokensFile = path.join(dir, "tokens.json");
const archiveFile = path.join(dir, "room.jsonl");
fs.writeFileSync(tokensFile, JSON.stringify({ owner: HUB_SECRET, alice: { token: OTHER_SEAT_TOKEN } }));
fs.writeFileSync(
  archiveFile,
  JSON.stringify({ id: 1, ts: "2026-12-09T06:00:00Z", from: "alice", to: "owner", text: "hello room" }) + "\n",
);
const { turnRel } = seedSeatTranscripts(dir);

const hub = await startFakeHub();
const clock = { t: Date.UTC(2030, 0, 1, 12, 0, 0) };
const portalLogs = [];
const portal = createPortalServer({
  host: "127.0.0.1",
  port: 0,
  me: "owner",
  hub: hub.url,
  dir,
  tokensFile,
  publicUrl: "http://127.0.0.1:0",
  now: () => clock.t,
  startPresence: false,
  watchArchive: false,
  log: (m) => portalLogs.push(String(m)),
});

try {
  const addr = await portal.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  // Update origin to the real ephemeral port for same-origin tests
  portal.setPublicUrl?.(base);

  // 1. Unauthenticated requests get sign-in page (HTML routes) or 401 (API/SSE/POST)
  {
    for (const p of ["/", "/seats", "/seats/local-seat", "/sessions"]) {
      const r = await fetch(`${base}${p}`, { redirect: "manual" });
      const html = await r.text();
      check(
        `unauthenticated GET ${p} gets 401 sign-in page without leaking hub token or data`,
        r.status === 401 && /sign in/i.test(html) && !html.includes(HUB_SECRET) && !html.includes("Fixed the typo"),
        `status=${r.status}`,
      );
    }
    for (const p of ["/state", "/events", "/api/seats", "/api/seats/local-seat/turns"]) {
      const ac = new AbortController();
      const r = await fetch(`${base}${p}`, { redirect: "manual", signal: ac.signal });
      const isStream = String(r.headers.get("content-type") || "").includes("text/event-stream");
      const body = isStream ? (ac.abort(), "") : await r.text();
      check(
        `unauthenticated GET ${p} refused with 401`,
        r.status === 401 && !body.includes(HUB_SECRET),
        `status=${r.status}`,
      );
    }
    const oldSecretPath = await fetch(`${base}/p/any-legacy-secret/`, { redirect: "manual" });
    check("legacy path secret /p/<secret>/ does not bypass sign-in", oldSecretPath.status === 401, `status=${oldSecretPath.status}`);

    const postNoAuth = await fetch(`${base}/send`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ text: "unauthorized" }),
    });
    check("unauthenticated POST /send refused with 401", postNoAuth.status === 401 && hub.posts.length === 0, `status=${postNoAuth.status}`);
  }

  // 2. Link-preview safety: GET /signin?code=... shows one button and does NOT spend the code
  let sessionCookie = "";
  let sessionId = "";
  {
    const code = portal.auth.signinCode("owner", { label: "phone", now: clock.t });
    const g1 = await fetch(`${base}/signin?code=${encodeURIComponent(code)}`);
    const h1 = await g1.text();
    const g2 = await fetch(`${base}/signin?code=${encodeURIComponent(code)}`);
    check(
      "GET /signin shows one-button confirm form and does not spend code on preview",
      g1.status === 200 && g2.status === 200 && /<form[^>]*method="post"[^>]*action="\/signin"/i.test(h1) && !h1.includes(HUB_SECRET),
      `status=${g1.status}/${g2.status}`,
    );

    // A browser sends "Origin: null" with a form from a no-referrer page, which the same-origin check refuses.
    check(
      "the sign-in page lets the browser send its origin to this portal (header and meta agree)",
      g1.headers.get("referrer-policy") === "same-origin" && h1.includes('<meta name="referrer" content="same-origin">') && !h1.includes("no-referrer"),
      `header=${g1.headers.get("referrer-policy")}`,
    );
    const nullOrigin = await fetch(`${base}/signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "null" },
      body: new URLSearchParams({ code }).toString(),
      redirect: "manual",
    });
    check("POST /signin with Origin: null is still refused (403)", nullOrigin.status === 403, `status=${nullOrigin.status}`);

    // Redeem via POST /signin -> 303 redirect + HttpOnly SameSite=Strict cookie
    const p1 = await fetch(`${base}/signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code }).toString(),
      redirect: "manual",
    });
    const ck = extractCookie(p1);
    sessionCookie = ck.pair;
    check(
      "POST /signin redeems code once and sets HttpOnly SameSite=Strict cookie",
      p1.status === 303 &&
        p1.headers.get("location") === "/" &&
        ck.pair.startsWith("chillacks_session=") &&
        /HttpOnly/i.test(ck.raw) &&
        /SameSite=Strict/i.test(ck.raw) &&
        /Path=\//.test(ck.raw),
      `status=${p1.status} set-cookie=${ck.raw}`,
    );

    // 3. A spent code refuses (403) on both GET and POST
    const gSpent = await fetch(`${base}/signin?code=${encodeURIComponent(code)}`);
    const gSpentHtml = await gSpent.text();
    check(
      "GET /signin with a spent code refuses with 403 instead of showing the sign-in button",
      gSpent.status === 403 && !/<button[^>]*type="submit"/i.test(gSpentHtml),
      `status=${gSpent.status}`,
    );

    const p2 = await fetch(`${base}/signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code }).toString(),
      redirect: "manual",
    });
    const h2 = await p2.text();
    check("a spent code refuses with 403", p2.status === 403 && !p2.headers.get("set-cookie") && /already used|expired/i.test(h2), `status=${p2.status}`);
  }

  // 4. An expired code refuses (403) after 15 minutes on both GET and POST
  {
    const expCode = portal.auth.signinCode("owner", { label: "late-phone", now: clock.t });
    clock.t += 15 * MIN + 1000;
    const gExp = await fetch(`${base}/signin?code=${encodeURIComponent(expCode)}`);
    const gExpHtml = await gExp.text();
    check(
      "GET /signin with an expired code refuses with 403 instead of showing the sign-in button",
      gExp.status === 403 && !/<button[^>]*type="submit"/i.test(gExpHtml),
      `status=${gExp.status}`,
    );

    const r = await fetch(`${base}/signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: expCode }).toString(),
      redirect: "manual",
    });
    check("an expired code (>15 min) refuses with 403", r.status === 403 && !r.headers.get("set-cookie"), `status=${r.status}`);
  }

  // 5. Authenticated access works; hub token NEVER reaches the browser; CSRF cross-origin refused
  {
    const headers = { cookie: sessionCookie };
    const home = await fetch(`${base}/`, { headers });
    const homeHtml = await home.text();
    check(
      "authenticated GET / returns 200 room page with security headers and no hub token",
      home.status === 200 &&
        homeHtml.includes("CHILLACKS") &&
        homeHtml.includes("/seats") &&
        homeHtml.includes("/sessions") &&
        !homeHtml.includes(HUB_SECRET) &&
        home.headers.get("cache-control") === "no-store" &&
        home.headers.get("x-content-type-options") === "nosniff",
      `status=${home.status}`,
    );

    const st = await fetch(`${base}/state`, { headers });
    const stText = await st.text();
    check("authenticated GET /state returns roster and never leaks hub token", st.status === 200 && JSON.parse(stText).me === "owner" && !stText.includes(HUB_SECRET), `status=${st.status}`);

    // Cross-origin, missing Origin, and null Origin POST /send with valid cookie are refused (403)
    const csrf = await fetch(`${base}/send`, {
      method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json", origin: "http://evil.example" },
      body: JSON.stringify({ text: "csrf attempt" }),
    });
    const noOrigin = await fetch(`${base}/send`, {
      method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json" },
      body: JSON.stringify({ text: "missing origin" }),
    });
    const nullOrigin = await fetch(`${base}/send`, {
      method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json", origin: "null" },
      body: JSON.stringify({ text: "null origin" }),
    });
    check(
      "cross-origin, missing-Origin, and null-Origin POST /send with valid cookie refused (403)",
      csrf.status === 403 && noOrigin.status === 403 && nullOrigin.status === 403 && hub.posts.length === 0,
      `cross=${csrf.status} missing=${noOrigin.status} null=${nullOrigin.status}`,
    );

    // Same-origin POST /send forwards to hub with server-side hub token (never exposed to browser)
    const okSend = await fetch(`${base}/send`, {
      method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json", origin: base },
      body: JSON.stringify({ to: "local-seat", text: "hi seat" }),
    });
    const okSendText = await okSend.text();
    check(
      "same-origin POST /send forwards to hub with server token and never returns hub token",
      okSend.status === 200 &&
        hub.posts.length === 1 &&
        hub.posts[0].token === HUB_SECRET &&
        hub.posts[0].body.text === "hi seat" &&
        !okSendText.includes(HUB_SECRET),
      `status=${okSend.status} posts=${hub.posts.length}`,
    );
  }

  // 6. Per-seat pages behind sign-in: list, turns, files read, diffs, XSS escaping, path-traversal guard
  {
    const headers = { cookie: sessionCookie };
    const seatsPage = await fetch(`${base}/seats`, { headers });
    const seatsHtml = await seatsPage.text();
    check(
      "authenticated GET /seats lists local-seat without leaking hub token",
      seatsPage.status === 200 && seatsHtml.includes("local-seat") && !seatsHtml.includes(HUB_SECRET),
      `status=${seatsPage.status}`,
    );

    const seatPage = await fetch(`${base}/seats/local-seat`, { headers });
    const seatHtml = await seatPage.text();
    check(
      "authenticated GET /seats/local-seat renders prompt, tool calls, files read, diffs, and escaped reply",
      seatPage.status === 200 &&
        seatHtml.includes("chillacks-42") &&
        seatHtml.includes("Please inspect src/demo.mjs") &&
        seatHtml.includes("read_file") &&
        seatHtml.includes("edit_file") &&
        seatHtml.includes("src/demo.mjs") &&
        seatHtml.includes("-export const greeting") &&
        seatHtml.includes("+export const greeting") &&
        seatHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;") &&
        seatHtml.includes("&lt;script&gt;alert(&#39;tool&#39;)&lt;/script&gt;") &&
        seatHtml.includes("&lt;script&gt;alert(&#39;prompt&#39;)&lt;/script&gt;") &&
        !seatHtml.includes("<script>alert(") &&
        !seatHtml.includes(HUB_SECRET),
      `status=${seatPage.status}`,
    );

    const turnApi = await fetch(`${base}/api/seats/local-seat/turn?file=${encodeURIComponent(turnRel)}`, { headers });
    const turnJson = await turnApi.json();
    check("GET /api/seats/local-seat/turn returns full turn JSON", turnApi.status === 200 && turnJson.turn === "chillacks-42", `status=${turnApi.status}`);

    // Path traversal and invalid seat-name attempts refused with 400
    const travSeat = await fetch(`${base}/seats/..%2Ftokens.json`, { headers });
    const travHidden = await fetch(`${base}/seats/.hidden`, { headers });
    const travApiSeat = await fetch(`${base}/api/seats/..%2Ftokens.json/turns`, { headers });
    const travFile = await fetch(`${base}/api/seats/local-seat/turn?file=../../tokens.json`, { headers });
    check(
      "seat page and turn API reject path traversal attempts",
      travSeat.status === 400 && travHidden.status === 400 && travApiSeat.status === 400 && travFile.status === 400,
      `seat=${travSeat.status} hidden=${travHidden.status} apiSeat=${travApiSeat.status} file=${travFile.status}`,
    );

    // Fallback scan works when index.jsonl is absent (only turns/<day>/*.json exists)
    const fbDir = path.join(dir, "seats", "fallback-seat", "turns", "2026-12-09");
    fs.mkdirSync(fbDir, { recursive: true });
    fs.writeFileSync(
      path.join(fbDir, "020000Z-t1.json"),
      JSON.stringify({
        v: 1,
        seat: "fallback-seat",
        turn: "t1",
        msg: { id: 9, from: "lead", text: "ping" },
        started: "2026-12-09T02:00:00.000Z",
        ended: "2026-12-09T02:00:01.000Z",
        outcome: "settled",
        prompt: "ping fallback",
        steps: [{ thought: "quick check" }],
        reply: "pong fallback",
      }),
    );
    const fbRes = await fetch(`${base}/seats/fallback-seat`, { headers });
    const fbHtml = await fbRes.text();
    check(
      "seat page falls back to scanning turns/<day>/*.json when index.jsonl is absent",
      fbRes.status === 200 && fbHtml.includes("ping fallback") && fbHtml.includes("pong fallback") && fbHtml.includes("quick check"),
      `status=${fbRes.status}`,
    );
  }

  // 7. Sessions listing and immediate revocation (plus SSE drop, signout, and disk secret check)
  {
    const headers = { cookie: sessionCookie };
    const sessPage = await fetch(`${base}/sessions`, { headers });
    const sessHtml = await sessPage.text();
    const sessions = portal.auth.listSessions({ now: clock.t });
    sessionId = sessions[0]?.id || "";
    check(
      "GET /sessions lists active device session without leaking cookie value or hub token",
      sessPage.status === 200 && sessionId && sessHtml.includes(sessionId) && !sessHtml.includes(sessionCookie.split("=")[1]) && !sessHtml.includes(HUB_SECRET),
      `status=${sessPage.status} id=${sessionId}`,
    );

    // Persisted auth file on disk holds ONLY hashes, never plaintext session token or hub token
    const rawDisk = fs.readFileSync(path.join(dir, "portal-auth.json"), "utf8");
    const rawTok = sessionCookie.split("=")[1];
    check(
      "portal-auth.json on disk stores hashes only (no plaintext session token or hub token)",
      !rawDisk.includes(rawTok) && !rawDisk.includes(HUB_SECRET),
    );

    // Open an active SSE stream on /events before revoking the session
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${base}/events`, { headers, signal: sseAbort.signal });
    const sseReader = sseRes.body.getReader();
    const firstChunk = await sseReader.read();
    const firstText = new TextDecoder().decode(firstChunk.value || new Uint8Array());
    const hadWatcher = portal.activeWatchers === 1;

    // Revoke session via API (same-origin POST) -> immediate refusal on next request AND drops active SSE stream
    const rev = await fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}/revoke`, {
      method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json", origin: base },
      body: "{}",
    });
    check("POST /api/sessions/:id/revoke succeeds", rev.status === 200, `status=${rev.status}`);

    // Confirm the active SSE stream closed promptly
    const nextChunk = await Promise.race([
      sseReader.read(),
      new Promise((r) => setTimeout(() => r({ timeout: true }), 1500)),
    ]);
    sseAbort.abort();
    check(
      "revoking a session immediately drops its active /events SSE stream",
      hadWatcher && firstText.includes(": connected") && nextChunk.done === true && portal.activeWatchers === 0,
      `hadWatcher=${hadWatcher} done=${nextChunk.done} timeout=${Boolean(nextChunk.timeout)} watchers=${portal.activeWatchers}`,
    );

    const afterHome = await fetch(`${base}/`, { headers });
    const afterSeat = await fetch(`${base}/seats/local-seat`, { headers });
    const afterState = await fetch(`${base}/state`, { headers });
    check(
      "a revoked session is immediately refused on /, /seats/:seat, and /state",
      afterHome.status === 401 && afterSeat.status === 401 && afterState.status === 401,
      `statuses=${afterHome.status}/${afterSeat.status}/${afterState.status}`,
    );

    // Cross-origin POST /signin refused without spending the code, and /api/signout clears cookie
    const soCode = portal.auth.signinCode("owner", { now: clock.t });
    const xOriginSignin = await fetch(`${base}/signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" },
      body: new URLSearchParams({ code: soCode }).toString(),
      redirect: "manual",
    });
    const okSignin = await fetch(`${base}/signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: base },
      body: new URLSearchParams({ code: soCode }).toString(),
      redirect: "manual",
    });
    const soCookie = extractCookie(okSignin);
    check(
      "cross-origin POST /signin is refused (403) without spending the code",
      xOriginSignin.status === 403 && okSignin.status === 303 && soCookie.pair.startsWith("chillacks_session="),
      `cross=${xOriginSignin.status} same=${okSignin.status}`,
    );

    const signout = await fetch(`${base}/api/signout`, {
      method: "POST",
      headers: { cookie: soCookie.pair, "content-type": "application/json", origin: base },
      body: "{}",
    });
    const clearCk = signout.headers.get("set-cookie") || "";
    const afterSignout = await fetch(`${base}/state`, { headers: { cookie: soCookie.pair } });
    check(
      "POST /api/signout clears cookie (Max-Age=0) and immediately revokes the session",
      signout.status === 200 && clearCk.includes("Max-Age=0") && afterSignout.status === 401,
      `status=${signout.status} after=${afterSignout.status}`,
    );
  }

  // 8. CLI signin [--page] sends link over ntfy and prints nothing secret to stdout; sessions/revoke work cross-process
  {
    const ntfyCalls = [];
    const stdout = [];
    const stderr = [];
    await runCli(["signin", "--page", "--label", "pixel"], {
      dir,
      me: "owner",
      publicUrl: "https://portal.example:8818",
      ntfy: { url: "https://ntfy.example", topic: "alerts", token: "ntfy-tok" },
      now: () => clock.t,
      stdout: (s) => stdout.push(s),
      stderr: (s) => stderr.push(s),
      fetch: async (url, init) => {
        ntfyCalls.push({ url, headers: init.headers, body: init.body });
        return { ok: true, status: 200 };
      },
    });
    const clickUrl = ntfyCalls[0]?.headers?.Click || "";
    check(
      "CLI signin --page sends one-time link to ntfy and prints nothing secret to stdout",
      ntfyCalls.length === 1 &&
        ntfyCalls[0].url === "https://ntfy.example/alerts" &&
        clickUrl.startsWith("https://portal.example:8818/signin?code=once_") &&
        stdout.length === 0,
      `calls=${ntfyCalls.length} click=${clickUrl} stdout=${stdout.length}`,
    );

    // Code minted by CLI is immediately redeemable by the already-running portal server!
    const mintedCode = new URL(clickUrl).searchParams.get("code");
    const cliRedeem = await fetch(`${base}/signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: mintedCode }).toString(),
      redirect: "manual",
    });
    const ck2 = extractCookie(cliRedeem);
    check("code minted by CLI signin works immediately against running portal", cliRedeem.status === 303 && ck2.pair.startsWith("chillacks_session="), `status=${cliRedeem.status}`);

    // CLI revoke --all immediately kills the running server's session!
    const cliOut = [];
    await runCli(["revoke", "--all"], { dir, now: () => clock.t, stdout: (s) => cliOut.push(s), stderr: () => {} });
    const afterCliRevoke = await fetch(`${base}/state`, { headers: { cookie: ck2.pair } });
    check("CLI revoke --all immediately refuses active session on running server", afterCliRevoke.status === 401, `status=${afterCliRevoke.status}`);
  }

  // 9. Secure cookie attribute set automatically when publicUrl is https:
  {
    const httpsPortal = createPortalServer({
      host: "127.0.0.1",
      port: 0,
      me: "owner",
      hub: hub.url,
      dir,
      tokensFile,
      publicUrl: "https://portal.example:8818",
      now: () => clock.t,
      startPresence: false,
      watchArchive: false,
      log: () => {},
    });
    try {
      const a2 = await httpsPortal.listen();
      const c = httpsPortal.auth.signinCode("owner", { now: clock.t });
      const r = await fetch(`http://127.0.0.1:${a2.port}/signin`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code: c }).toString(),
        redirect: "manual",
      });
      const sc = r.headers.get("set-cookie") || "";
      check("Set-Cookie includes Secure when publicUrl uses https:", /;\s*Secure\b/i.test(sc), sc);
    } finally {
      await httpsPortal.close();
    }
  }

  // 10. Expired session (>90 days) is refused
  {
    const c = portal.auth.signinCode("owner", { now: clock.t });
    const r = await fetch(`${base}/signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: c }).toString(),
      redirect: "manual",
    });
    const ck = extractCookie(r);
    clock.t += 90 * DAY + 1000;
    const afterExp = await fetch(`${base}/state`, { headers: { cookie: ck.pair } });
    check("an expired session (>90 days) is refused with 401", afterExp.status === 401, `status=${afterExp.status}`);
  }

  // 11. Hub token never appears in any route response, header, cookie, or server log line (L4 sweep)
  {
    const c = portal.auth.signinCode("owner", { now: clock.t });
    const gSign = await fetch(`${base}/signin?code=${encodeURIComponent(c)}`);
    const pSign = await fetch(`${base}/signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: base },
      body: new URLSearchParams({ code: c }).toString(),
      redirect: "manual",
    });
    const ck = extractCookie(pSign);
    const hGet = { cookie: ck.pair };
    const hPost = { cookie: ck.pair, "content-type": "application/json", origin: base };

    const checks = [
      ["GET /healthz", await fetch(`${base}/healthz`)],
      ["GET /signin", gSign],
      ["POST /signin", pSign],
      ["GET /", await fetch(`${base}/`, { headers: hGet })],
      ["GET /state", await fetch(`${base}/state`, { headers: hGet })],
      ["POST /send", await fetch(`${base}/send`, { method: "POST", headers: hPost, body: JSON.stringify({ text: "sweep" }) })],
      ["POST /channel", await fetch(`${base}/channel`, { method: "POST", headers: hPost, body: JSON.stringify({ action: "join", channel: "ops" }) })],
      ["POST /ack", await fetch(`${base}/ack`, { method: "POST", headers: hPost, body: JSON.stringify({ ref: 1, note: "ok" }) })],
      ["GET /seats", await fetch(`${base}/seats`, { headers: hGet })],
      ["GET /seats/local-seat", await fetch(`${base}/seats/local-seat`, { headers: hGet })],
      ["GET /api/seats", await fetch(`${base}/api/seats`, { headers: hGet })],
      ["GET /api/seats/local-seat/turns", await fetch(`${base}/api/seats/local-seat/turns`, { headers: hGet })],
      ["GET /api/seats/local-seat/turn", await fetch(`${base}/api/seats/local-seat/turn?file=${encodeURIComponent(turnRel)}`, { headers: hGet })],
      ["GET /sessions", await fetch(`${base}/sessions`, { headers: hGet })],
      ["GET /api/sessions", await fetch(`${base}/api/sessions`, { headers: hGet })],
    ];

    // Also inspect initial SSE /events chunk and headers
    const sseAc = new AbortController();
    const sseR = await fetch(`${base}/events`, { headers: hGet, signal: sseAc.signal });
    const sseChunk = new TextDecoder().decode((await sseR.body.getReader().read()).value || new Uint8Array());
    sseAc.abort();

    // Sign out last so every authenticated route above ran with a live cookie
    checks.push(["POST /api/signout", await fetch(`${base}/api/signout`, { method: "POST", headers: hPost, body: "{}" })]);

    const leaks = [];
    for (const [label, res] of checks) {
      const hdrs = [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");
      const body = await res.text();
      if (hdrs.includes(HUB_SECRET) || body.includes(HUB_SECRET)) leaks.push(label);
    }
    const sseHdrs = [...sseR.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");
    if (sseHdrs.includes(HUB_SECRET) || sseChunk.includes(HUB_SECRET)) leaks.push("GET /events");
    if (portalLogs.join("\n").includes(HUB_SECRET)) leaks.push("portalLogs");

    check(
      "hub token never appears in any route response, header, cookie, SSE stream, or log line",
      leaks.length === 0,
      leaks.join(", "),
    );
  }

  // 12. L4: transcripts containing readable tokens (speaking token or tokens.json) are redacted on every seat route
  {
    const leakSeatDir = path.join(dir, "seats", "leaky-seat");
    const leakTurnRel = "turns/2026-12-09/070000Z-leak-1.json";
    fs.mkdirSync(path.join(leakSeatDir, "turns", "2026-12-09"), { recursive: true });
    const leakRec = {
      v: 1,
      seat: "leaky-seat",
      turn: "leak-1",
      msg: { id: 99, from: "alice", to: "leaky-seat" },
      started: "2026-12-09T07:00:00.000Z",
      ended: "2026-12-09T07:00:02.000Z",
      outcome: "settled",
      prompt: `debug token ${HUB_SECRET}`,
      steps: [
        { tool: "read_file", call: "c1", args: '{"path":"tokens.json"}', result: `{"owner":"${HUB_SECRET}","alice":"${OTHER_SEAT_TOKEN}"}`, isError: false, ms: 3 },
      ],
      reply: `saw ${HUB_SECRET} and ${OTHER_SEAT_TOKEN}`,
    };
    fs.writeFileSync(path.join(leakSeatDir, leakTurnRel), JSON.stringify(leakRec));
    fs.writeFileSync(
      path.join(leakSeatDir, "index.jsonl"),
      JSON.stringify({ v: 1, file: leakTurnRel, seat: "leaky-seat", turn: "leak-1", msg_id: 99, from: "alice", started: leakRec.started, ended: leakRec.ended, outcome: "settled", tools: 1, tool_errors: 0, reply: leakRec.reply }) + "\n",
    );

    const c = portal.auth.signinCode("owner", { now: clock.t });
    const p = await fetch(`${base}/signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: base },
      body: new URLSearchParams({ code: c }).toString(),
      redirect: "manual",
    });
    const h = { cookie: extractCookie(p).pair };
    const bodies = await Promise.all([
      fetch(`${base}/seats`, { headers: h }).then((r) => r.text()),
      fetch(`${base}/seats/leaky-seat`, { headers: h }).then((r) => r.text()),
      fetch(`${base}/api/seats`, { headers: h }).then((r) => r.text()),
      fetch(`${base}/api/seats/leaky-seat/turns`, { headers: h }).then((r) => r.text()),
      fetch(`${base}/api/seats/leaky-seat/turn?file=${encodeURIComponent(leakTurnRel)}`, { headers: h }).then((r) => r.text()),
    ]);
    const leaked = bodies.some((b) => b.includes(HUB_SECRET) || b.includes(OTHER_SEAT_TOKEN));
    const redacted = bodies.every((b) => b.includes("[REDACTED]"));
    check(
      "seat HTML and API routes redact speaking token and all tokens.json values from transcripts",
      !leaked && redacted,
      `leaked=${leaked} redacted=${redacted}`,
    );
  }

  // 13. L5: symlinked seat dir and symlinked turns dir pointing outside <archive>/seats/ are refused
  {
    const outTurnRel = "turns/2026-12-09/080000Z-escape.json";
    fs.mkdirSync(path.join(outsideDir, "turns", "2026-12-09"), { recursive: true });
    fs.writeFileSync(
      path.join(outsideDir, outTurnRel),
      JSON.stringify({ v: 1, seat: "linkseat", turn: "escape", started: "2026-12-09T08:00:00Z", ended: "2026-12-09T08:00:01Z", outcome: "settled", prompt: "OUTSIDE_ARCHIVE_SECRET", steps: [], reply: "OUTSIDE_ARCHIVE_SECRET" }),
    );
    fs.writeFileSync(
      path.join(outsideDir, "index.jsonl"),
      JSON.stringify({ v: 1, file: outTurnRel, seat: "linkseat", turn: "escape", started: "2026-12-09T08:00:00Z", ended: "2026-12-09T08:00:01Z", outcome: "settled", tools: 0, tool_errors: 0, reply: "OUTSIDE_ARCHIVE_SECRET" }) + "\n",
    );

    // Shape 1: symlinked seat dir (<archive>/seats/linkseat -> outsideDir)
    fs.symlinkSync(outsideDir, path.join(dir, "seats", "linkseat"), SYMLINK_DIR_TYPE);
    // Shape 2: real seat dir with symlinked turns dir (<archive>/seats/turnlink/turns -> outsideDir/turns)
    const turnlinkDir = path.join(dir, "seats", "turnlink");
    fs.mkdirSync(turnlinkDir, { recursive: true });
    fs.symlinkSync(path.join(outsideDir, "turns"), path.join(turnlinkDir, "turns"), SYMLINK_DIR_TYPE);
    fs.writeFileSync(
      path.join(turnlinkDir, "index.jsonl"),
      JSON.stringify({ v: 1, file: outTurnRel, seat: "turnlink", turn: "escape", started: "2026-12-09T08:00:00Z", ended: "2026-12-09T08:00:01Z", outcome: "settled", tools: 0, tool_errors: 0, reply: "local summary" }) + "\n",
    );

    const c = portal.auth.signinCode("owner", { now: clock.t });
    const p = await fetch(`${base}/signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: base },
      body: new URLSearchParams({ code: c }).toString(),
      redirect: "manual",
    });
    const h = { cookie: extractCookie(p).pair };
    const rSeats = await fetch(`${base}/api/seats`, { headers: h }).then((r) => r.text());
    const rLinkSeat = await fetch(`${base}/seats/linkseat`, { headers: h });
    const rLinkSeatText = await rLinkSeat.text();
    const rLinkTurns = await fetch(`${base}/api/seats/linkseat/turns`, { headers: h });
    const rTurnLinkPage = await fetch(`${base}/seats/turnlink`, { headers: h }).then((r) => r.text());
    const rTurnLinkApi = await fetch(`${base}/api/seats/turnlink/turn?file=${encodeURIComponent(outTurnRel)}`, { headers: h });
    const rTurnLinkApiText = await rTurnLinkApi.text();
    const noOutside = ![rSeats, rLinkSeatText, rTurnLinkPage, rTurnLinkApiText].some((s) => s.includes("OUTSIDE_ARCHIVE_SECRET"));
    check(
      "symlinked seat dir and symlinked turns dir outside <archive>/seats/ are confined and refused",
      !rSeats.includes("linkseat") && rLinkSeat.status === 404 && rLinkTurns.status === 404 && rTurnLinkApi.status === 404 && noOutside,
      `linkSeat=${rLinkSeat.status} linkTurns=${rLinkTurns.status} turnLinkApi=${rTurnLinkApi.status} noOutside=${noOutside}`,
    );
  }

  // 14. L2: CLI revoke closes open /events SSE stream even when CHILLACKS_PORTAL_AUTH is outside <archive>
  {
    const separateAuthFile = path.join(sepAuthDir, "portal-auth.json");
    const sepPortal = createPortalServer({
      host: "127.0.0.1",
      port: 0,
      me: "owner",
      hub: hub.url,
      dir,
      tokensFile,
      authFile: separateAuthFile,
      now: () => clock.t,
      startPresence: false,
      watchArchive: true,
      log: () => {},
    });
    try {
      const aSep = await sepPortal.listen();
      const baseSep = `http://127.0.0.1:${aSep.port}`;
      sepPortal.setPublicUrl(baseSep);
      const code = sepPortal.auth.signinCode("owner", { now: clock.t });
      const red = await fetch(`${baseSep}/signin`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: baseSep },
        body: new URLSearchParams({ code }).toString(),
        redirect: "manual",
      });
      const ck = extractCookie(red).pair;
      const ac = new AbortController();
      const sse = await fetch(`${baseSep}/events`, { headers: { cookie: ck }, signal: ac.signal });
      const reader = sse.body.getReader();
      await reader.read(); // ": connected"
      const hadOne = sepPortal.activeWatchers === 1;

      await runCli(["revoke", "--all"], { authFile: separateAuthFile, now: () => clock.t, stdout: () => {}, stderr: () => {} });
      const doneRes = await Promise.race([
        reader.read(),
        new Promise((r) => setTimeout(() => r({ timeout: true }), 2500)),
      ]);
      ac.abort();
      check(
        "CLI revoke closes open /events SSE stream even when CHILLACKS_PORTAL_AUTH is outside <archive>",
        hadOne && doneRes.done === true && sepPortal.activeWatchers === 0,
        `hadOne=${hadOne} done=${doneRes.done} timeout=${Boolean(doneRes.timeout)} watchers=${sepPortal.activeWatchers}`,
      );
    } finally {
      await sepPortal.close();
    }
  }

  // 15. L1/L2: concurrent CLI sign-ins use file locking so 20 parallel mints keep all 20 codes
  {
    const raceAuthFile = path.join(sepAuthDir, "race-auth.json");
    const N = 20;
    const runOne = () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [PORTAL_BIN, "signin"], {
          env: { ...process.env, CHILLACKS_PORTAL_AUTH: raceAuthFile, CHILLACKS_PORTAL_URL: "https://portal.example:8818", CHILLACKS_PORTAL_AS: "owner" },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (err += d));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, out: out.trim(), err: err.trim() }));
      });
    const results = await Promise.all(Array.from({ length: N }, runOne));
    const failed = results.filter((r) => r.code !== 0 || !r.out.includes("/signin?code=once_"));
    const allZero = failed.length === 0;
    const stored = fs.existsSync(raceAuthFile) ? JSON.parse(fs.readFileSync(raceAuthFile, "utf8")) : { codes: [] };
    check(
      "20 parallel CLI signins preserve all 20 codes via file locking",
      allZero && Array.isArray(stored.codes) && stored.codes.length === N,
      `allZero=${allZero} stored=${stored.codes?.length}${failed.length ? ` err=${failed.map((f) => `${f.code}:${f.err}`).join("; ")}` : ""}`,
    );
  }
} finally {
  await portal.close();
  await hub.close();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(outsideDir, { recursive: true, force: true });
  fs.rmSync(sepAuthDir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
