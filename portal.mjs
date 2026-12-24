#!/usr/bin/env node
/* portal.mjs: owner window into the chillacks room and local seats.
 *
 * The hub refuses browser-shaped requests, so this portal acts as a server-side
 * client: the browser authenticates to the portal with a one-time sign-in link
 * (HttpOnly, SameSite=Strict session cookie), and the portal speaks to the hub
 * with the owner's hub token. The browser never sees a hub token; the hub never
 * sees a browser.
 *
 * Commands:
 *   node portal.mjs [serve]                       run the portal server
 *   node portal.mjs signin [--page] [--label X]   mint a 15-minute one-time sign-in link
 *   node portal.mjs sessions                      list device sessions (no secrets)
 *   node portal.mjs revoke <id | --all>           revoke one or all sessions
 *
 * Environment:
 *   CHILLACKS_PORTAL_HOST    bind address (default 0.0.0.0)
 *   CHILLACKS_PORTAL_PORT    bind port (default 8818)
 *   CHILLACKS_PORTAL_URL     public base URL for sign-in links and same-origin checks
 *   CHILLACKS_PORTAL_AS      room identity (default "michael")
 *   CHILLACKS_HUB            hub URL (default http://127.0.0.1:8790)
 *   CHILLACKS_ARCHIVE        archive dir (default ~/.stewards/chillacks)
 *   CHILLACKS_TOKENS         tokens.json path (default <archive>/tokens.json)
 *   CHILLACKS_PORTAL_AUTH    session store path (default <archive>/portal-auth.json)
 *   CHILLACKS_NTFY_URL       ntfy server URL for `signin --page`
 *   CHILLACKS_NTFY_TOPIC     ntfy topic for `signin --page`
 *   CHILLACKS_NTFY_TOKEN     optional ntfy Bearer token (or CHILLACKS_NTFY_TOKEN_FILE)
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { URL, fileURLToPath } from "node:url";
import {
  COOKIE_NAME,
  CODE_TTL_MS,
  SESSION_TTL_MS,
  openAuthStore,
  parseCookies,
  isSameOrigin,
  sessionCookieHeader,
  clearCookieHeader,
  makeNtfy,
} from "./portal-auth.mjs";
import { createConvIndex, CLIENT_LIB } from "./conv.mjs";
import { hashSessionToken } from "./pairing/crypto.mjs";
import { PairingStore } from "./pairing/store.mjs";
import { PairingEngine, ProtocolError } from "./pairing/protocol.mjs";
import {
  resolveRosterPublicKey,
  loadOrRestoreProjectionFile,
  watchSignedProjectionFile,
  loadOrRestoreRevocationOverlayFile,
  watchSignedRevocationOverlayFile,
} from "./pairing/projection.mjs";
import { createChillacksClientAuth } from "./pairing/seat-auth.mjs";

const SEAT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_BODY = 200_000;
const HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const enc = (s) => encodeURIComponent(String(s ?? ""));

function fmtUtc(isoOrMs) {
  if (!isoOrMs) return "";
  const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ms)) return String(isoOrMs);
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19) + "Z";
}

function fmtDuration(startIso, endIso) {
  const a = Date.parse(startIso || "");
  const b = Date.parse(endIso || "");
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return "";
  const ms = b - a;
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

// --- Seat transcript reader (<archive>/seats/<seat>/) -----------------------

export function isValidSeatName(seat) {
  return typeof seat === "string" && SEAT_RE.test(seat) && seat !== "." && seat !== "..";
}

const normFsPath = (p) => (process.platform === "win32" ? p.toLowerCase() : p);

function realSeatsRoot(seatsDir) {
  if (!seatsDir) return null;
  try {
    return fs.realpathSync(seatsDir);
  } catch {
    return null;
  }
}

function underReal(rootReal, targetPath) {
  if (!rootReal || !targetPath) return null;
  let targetReal;
  try {
    targetReal = fs.realpathSync(targetPath);
  } catch {
    return null;
  }
  const base = normFsPath(rootReal);
  const cand = normFsPath(targetReal);
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  return cand.startsWith(prefix) ? targetReal : null;
}

function safeTurnPath(seatsDir, seat, relFile) {
  if (!isValidSeatName(seat)) return null;
  if (typeof relFile !== "string" || !relFile || relFile.includes("\0")) return null;
  const seatDir = path.resolve(seatsDir, seat);
  const turnsRoot = path.resolve(seatDir, "turns");
  const resolved = path.resolve(seatDir, relFile);
  if (!normFsPath(resolved).startsWith(normFsPath(turnsRoot + path.sep)) || !resolved.endsWith(".json")) return null;
  return resolved;
}

export function readSeatIndex(seatsDir, seat, { limit = 50 } = {}) {
  if (!isValidSeatName(seat)) return null;
  const rootReal = realSeatsRoot(seatsDir);
  if (!rootReal) return null;
  const seatReal = underReal(rootReal, path.join(rootReal, seat));
  if (!seatReal) return null;
  let seatSt;
  try { seatSt = fs.statSync(seatReal); } catch { return null; }
  if (!seatSt.isDirectory()) return null;

  const idxCandidate = path.join(seatReal, "index.jsonl");
  const turnsReal = underReal(seatReal, path.join(seatReal, "turns"));
  const rows = [];
  if (fs.existsSync(idxCandidate)) {
    const idxReal = underReal(seatReal, idxCandidate);
    if (!idxReal) return null;
    const lines = fs.readFileSync(idxReal, "utf8").split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (rec && typeof rec.file === "string" && safeTurnPath(rootReal, seat, rec.file)) {
          const turnFull = safeTurnPath(rootReal, seat, rec.file);
          if (turnFull && fs.existsSync(turnFull)) {
            if (!turnsReal || !underReal(turnsReal, turnFull)) continue;
          }
          rows.push(rec);
        }
      } catch {
        // skip corrupt line
      }
    }
  } else if (turnsReal) {
    // Fallback if index.jsonl is absent: scan turns/<day>/*.json confined under turnsReal
    for (const day of fs.readdirSync(turnsReal).sort()) {
      const dayReal = underReal(turnsReal, path.join(turnsReal, day));
      if (!dayReal) continue;
      let st;
      try { st = fs.statSync(dayReal); } catch { continue; }
      if (!st.isDirectory()) continue;
      for (const f of fs.readdirSync(dayReal).filter((x) => x.endsWith(".json")).sort()) {
        const rel = `turns/${day}/${f}`;
        const rec = readSeatTurn(rootReal, seat, rel);
        if (!rec) continue;
        const tools = Array.isArray(rec.steps) ? rec.steps.filter((s) => s && s.tool) : [];
        rows.push({
          v: rec.v || 1,
          file: rel,
          seat: rec.seat || seat,
          turn: rec.turn || f.replace(/\.json$/, ""),
          msg_id: rec.msg?.id ?? null,
          from: rec.msg?.from ?? null,
          started: rec.started || null,
          ended: rec.ended || null,
          outcome: rec.outcome || "",
          tools: tools.length,
          tool_errors: tools.filter((s) => s.isError).length,
          reply: String(rec.reply || "").slice(0, 200),
        });
      }
    }
  }
  const lim = Math.max(1, Math.min(200, Number(limit) || 50));
  return rows.slice(-lim).reverse();
}

export function readSeatTurn(seatsDir, seat, relFile) {
  const rootReal = realSeatsRoot(seatsDir);
  if (!rootReal) return null;
  const seatReal = underReal(rootReal, path.join(rootReal, seat));
  if (!seatReal) return null;
  const turnsReal = underReal(seatReal, path.join(seatReal, "turns"));
  if (!turnsReal) return null;
  const full = safeTurnPath(rootReal, seat, relFile);
  if (!full) return null;
  const fullReal = underReal(turnsReal, full);
  if (!fullReal) return null;
  try {
    return JSON.parse(fs.readFileSync(fullReal, "utf8"));
  } catch {
    return null;
  }
}

export function listSeats(seatsDir) {
  const rootReal = realSeatsRoot(seatsDir);
  if (!rootReal) return [];
  const out = [];
  for (const name of fs.readdirSync(rootReal)) {
    if (!isValidSeatName(name)) continue;
    const seatReal = underReal(rootReal, path.join(rootReal, name));
    if (!seatReal) continue;
    let st;
    try { st = fs.statSync(seatReal); } catch { continue; }
    if (!st.isDirectory()) continue;
    const recent = readSeatIndex(rootReal, name, { limit: 200 }) || [];
    const latest = recent[0] || null;
    out.push({
      seat: name,
      turns: recent.length,
      lastEnded: latest?.ended || null,
      lastOutcome: latest?.outcome || "",
      lastFrom: latest?.from || null,
      lastReply: latest?.reply || "",
    });
  }
  return out.sort((a, b) => String(b.lastEnded || "").localeCompare(String(a.lastEnded || "")) || a.seat.localeCompare(b.seat));
}

function tryParseJson(s) {
  if (typeof s !== "string") return s && typeof s === "object" ? s : null;
  try { return JSON.parse(s); } catch { return null; }
}

const READ_TOOL_RE = /(?:^|[_-])(read|view|cat|open|inspect|list|ls|glob|find|grep)(?:$|[_-])/i;
const EDIT_TOOL_RE = /(?:^|[_-])(edit|write|patch|replace|create|modify|diff)(?:$|[_-])/i;
const PATH_KEYS = ["path", "file", "file_path", "filepath", "filename", "Path", "TargetFile", "AbsolutePath"];

function extractPathFromArgs(parsed) {
  if (!parsed || typeof parsed !== "object") return null;
  for (const k of PATH_KEYS) {
    if (typeof parsed[k] === "string" && parsed[k].trim()) return parsed[k].trim();
  }
  return null;
}

export function extractTurnHighlights(rec) {
  const steps = Array.isArray(rec?.steps) ? rec.steps : [];
  const filesReadSet = new Set();
  const diffs = [];
  const toolCalls = [];
  const thoughts = [];
  const compactions = [];

  for (const s of steps) {
    if (!s || typeof s !== "object") continue;
    if (s.thought) thoughts.push(String(s.thought));
    if (s.compaction) compactions.push(String(s.compaction));
    if (!s.tool) continue;

    const parsedArgs = tryParseJson(s.args);
    const filePath = extractPathFromArgs(parsedArgs);
    const toolName = String(s.tool);
    const resultStr = String(s.result ?? "");

    if (filePath && READ_TOOL_RE.test(toolName)) {
      filesReadSet.add(filePath);
    }

    const hasUnifiedDiff = /^---\s/m.test(resultStr) && /^\+\+\+\s/m.test(resultStr);
    const isEdit = EDIT_TOOL_RE.test(toolName);
    if (hasUnifiedDiff || isEdit) {
      const oldText =
        parsedArgs && typeof parsedArgs === "object"
          ? parsedArgs.old_string ?? parsedArgs.oldText ?? parsedArgs.Target ?? parsedArgs.old ?? null
          : null;
      const newText =
        parsedArgs && typeof parsedArgs === "object"
          ? parsedArgs.new_string ?? parsedArgs.newText ?? parsedArgs.Replacement ?? parsedArgs.new ?? parsedArgs.content ?? null
          : null;
      let diffText = "";
      if (hasUnifiedDiff) {
        diffText = resultStr;
      } else if (typeof oldText === "string" || typeof newText === "string") {
        const lines = [];
        if (filePath) lines.push(`--- ${filePath}`, `+++ ${filePath}`);
        if (typeof oldText === "string") for (const l of oldText.split("\n")) lines.push("-" + l);
        if (typeof newText === "string") for (const l of newText.split("\n")) lines.push("+" + l);
        diffText = lines.join("\n");
      }
      if (diffText) {
        diffs.push({ tool: toolName, file: filePath || "", diffText, isError: Boolean(s.isError), ms: s.ms });
      }
    }

    toolCalls.push({
      tool: toolName,
      call: s.call || "",
      args: typeof s.args === "string" ? s.args : JSON.stringify(s.args ?? null, null, 2),
      result: resultStr,
      isError: Boolean(s.isError),
      ms: s.ms,
      file: filePath || "",
    });
  }

  return { filesRead: [...filesReadSet], diffs, toolCalls, thoughts, compactions };
}

// --- HTML views (all dynamic values escaped server-side) --------------------

const SHARED_CSS = `
:root{--bg:#131217;--panel:#1b1a21;--line:#2a2833;--ink:#e8e2d9;--dim:#8d8798;
  --warm:#e0a458;--me:#7fc9a8;--dm:#c9a8e0;--ack:#5f5a6e;--all:#6e9fc9;--bad:#e07a74;--ok:#7fc9a8}
*{box-sizing:border-box;margin:0}
body{background:var(--bg);color:var(--ink);font:14px/1.5 ui-sans-serif,system-ui,sans-serif;min-height:100dvh}
a{color:var(--warm);text-decoration:none}a:hover{text-decoration:underline}
header.nav{display:flex;gap:12px;align-items:center;padding:10px 14px;border-bottom:1px solid var(--line);background:var(--panel);flex-wrap:wrap}
header.nav h1{font-size:14px;letter-spacing:.14em;color:var(--warm);font-weight:600;margin-right:4px}
header.nav nav{display:flex;gap:10px;align-items:center}
header.nav nav a{color:var(--dim);font-size:13px;padding:2px 8px;border:1px solid transparent;border-radius:999px}
header.nav nav a.on{color:var(--ink);border-color:var(--warm)}
main.wrap{max-width:920px;margin:0 auto;padding:18px 14px 48px;display:flex;flex-direction:column;gap:14px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px;display:flex;flex-direction:column;gap:10px}
.meta{font:12px ui-monospace,Consolas,monospace;color:var(--dim);display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.pill{font:11px ui-monospace,Consolas,monospace;padding:1px 7px;border-radius:999px;border:1px solid var(--line);color:var(--dim)}
.pill.ok{color:var(--ok);border-color:var(--ok)}.pill.bad{color:var(--bad);border-color:var(--bad)}.pill.warm{color:var(--warm);border-color:var(--warm)}
pre{background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:10px;overflow-x:auto;font:12.5px/1.45 ui-monospace,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
.diff-add{color:#8ce0ad}.diff-del{color:#f08a84}.diff-hdr{color:var(--dim)}
button{background:var(--bg);color:var(--ink);border:1px solid var(--line);border-radius:6px;font:inherit;padding:8px 14px;cursor:pointer}
button.go{background:var(--warm);color:#131217;border-color:var(--warm);font-weight:600}
button.danger{border-color:var(--bad);color:var(--bad)}
details{border:1px solid var(--line);border-radius:6px;padding:6px 10px;background:var(--bg)}
summary{cursor:pointer;font:12.5px ui-monospace,Consolas,monospace;color:var(--ink)}
.err{color:var(--bad)}.dim{color:var(--dim)}.row{display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.reply{border-left:3px solid var(--me);padding-left:10px;white-space:pre-wrap;overflow-wrap:anywhere}
.prompt{border-left:3px solid var(--dm);padding-left:10px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px}
`;

function navHeader(active, extra = "") {
  const link = (href, label, key) =>
    `<a href="${href}"${active === key ? ' class="on"' : ""}>${label}</a>`;
  return `<header class="nav"><h1>CHILLACKS</h1><nav>${link("/", "Room", "room")}${link("/seats", "Seats", "seats")}${link("/pair", "Pair", "pair")}${link("/sessions", "Sessions", "sessions")}</nav>${extra}</header>`;
}

function pageShell(title, active, body, script = "", referrer = "no-referrer") {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="${referrer}"><title>${esc(title)}</title><style>${SHARED_CSS}</style></head><body>${active ? navHeader(active) : ""}<main class="wrap">${body}</main>${script ? `<script>${script}</script>` : ""}</body></html>`;
}

// Under no-referrer a browser sends "Origin: null" with this form, and the same-origin check on POST /signin refuses it.
// same-origin sends the real origin to this portal and still nothing to any other site.
const SIGNIN_REFERRER = "same-origin";

function signinConfirmPage(code) {
  return pageShell(
    "chillacks sign in",
    "",
    `<div class="card"><h2>Sign in to chillacks</h2><p>This link signs this browser in to the chillacks portal. It works once.</p><form method="post" action="/signin"><input type="hidden" name="code" value="${esc(code)}"><button type="submit" class="go">Sign in</button></form></div>`,
    "",
    SIGNIN_REFERRER,
  );
}

function signedOutPage(message = "") {
  return pageShell(
    "chillacks sign in",
    "",
    `<div class="card"><h2>Sign in required</h2><p>This portal is accessed with a one-time sign-in link.</p><p class="dim">Run <code>node portal.mjs signin --page</code> on the host to send a link to your phone. A link works once and expires in 15 minutes.</p>${message ? `<p class="err">${esc(message)}</p>` : ""}</div>`,
  );
}

function renderDiffHtml(diffText) {
  return diffText
    .split("\n")
    .map((line) => {
      if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")) {
        return `<span class="diff-hdr">${esc(line)}</span>`;
      }
      if (line.startsWith("+")) return `<span class="diff-add">${esc(line)}</span>`;
      if (line.startsWith("-")) return `<span class="diff-del">${esc(line)}</span>`;
      return `<span>${esc(line)}</span>`;
    })
    .join("\n");
}

function renderSeatsIndexPage(seats) {
  if (!seats.length) {
    return pageShell(
      "chillacks seats",
      "seats",
      `<div class="card"><h2>Local seats</h2><p class="dim">No seat transcripts found yet under <code>&lt;archive&gt;/seats/&lt;seat&gt;/</code>.</p></div>`,
    );
  }
  const cards = seats
    .map(
      (s) =>
        `<div class="card"><div class="row"><a href="/seats/${enc(s.seat)}"><strong>${esc(s.seat)}</strong></a><span class="pill">${s.turns} turn${s.turns === 1 ? "" : "s"}</span></div>` +
        `<div class="meta"><span>last: ${esc(fmtUtc(s.lastEnded) || "none")}</span>${s.lastOutcome ? `<span class="pill ${s.lastOutcome === "settled" ? "ok" : "bad"}">${esc(s.lastOutcome)}</span>` : ""}${s.lastFrom ? `<span>from ${esc(s.lastFrom)}</span>` : ""}</div>` +
        `${s.lastReply ? `<p class="dim">${esc(s.lastReply)}</p>` : ""}</div>`,
    )
    .join("");
  return pageShell("chillacks seats", "seats", `<h2>Local seats</h2>${cards}`);
}

function renderSeatPage(seat, turns) {
  const head = `<div class="row"><div><h2>Seat: ${esc(seat)}</h2><p class="dim">${turns.length} recent turn${turns.length === 1 ? "" : "s"}</p></div><a href="/seats/${enc(seat)}"><button type="button">Refresh</button></a></div>`;
  if (!turns.length) {
    return pageShell(`seat ${seat}`, "seats", `${head}<div class="card"><p class="dim">No turns recorded for ${esc(seat)} yet.</p></div>`);
  }
  const cards = turns
    .map(({ summary, rec }) => {
      const h = extractTurnHighlights(rec || {});
      const dur = fmtDuration(rec?.started || summary.started, rec?.ended || summary.ended);
      const outcome = rec?.outcome || summary.outcome || "";
      const outcomeCls = outcome === "settled" ? "ok" : "bad";
      const from = rec?.msg?.from || summary.from || "";
      const msgId = rec?.msg?.id ?? summary.msg_id;
      const errCount = h.toolCalls.filter((t) => t.isError).length;

      const filesHtml = h.filesRead.length
        ? `<div class="meta"><span>files read:</span>${h.filesRead.map((f) => `<span class="pill">${esc(f)}</span>`).join("")}</div>`
        : "";

      const diffsHtml = h.diffs.length
        ? h.diffs
            .map(
              (d) =>
                `<details open><summary>diff: ${esc(d.file || d.tool)}${d.ms !== undefined ? ` (${esc(d.ms)}ms)` : ""}</summary><pre>${renderDiffHtml(d.diffText)}</pre></details>`,
            )
            .join("")
        : "";

      const toolsHtml = h.toolCalls.length
        ? h.toolCalls
            .map(
              (t) =>
                `<details><summary>tool: ${esc(t.tool)}${t.file ? ` (${esc(t.file)})` : ""}${t.ms !== undefined ? ` · ${esc(t.ms)}ms` : ""}${t.isError ? " · ERROR" : ""}</summary>` +
                `<p class="dim" style="margin:6px 0 4px">args</p><pre>${esc(t.args)}</pre>` +
                `${t.result ? `<p class="dim" style="margin:6px 0 4px">result</p><pre>${esc(t.result)}</pre>` : ""}</details>`,
            )
            .join("")
        : "";

      const thoughtsHtml = h.thoughts.length
        ? `<details><summary>thinking (${h.thoughts.length})</summary><pre>${esc(h.thoughts.join("\n\n---\n\n"))}</pre></details>`
        : "";

      const compHtml = h.compactions.length
        ? `<div class="meta">${h.compactions.map((c) => `<span class="pill warm">compaction: ${esc(c)}</span>`).join("")}</div>`
        : "";

      const promptText = rec?.prompt || "";
      const replyText = rec?.reply ?? summary.reply ?? "";

      return (
        `<article class="card">` +
        `<div class="meta"><strong>${esc(summary.turn || rec?.turn || "")}</strong>` +
        `<span>${esc(fmtUtc(rec?.ended || summary.ended))}</span>` +
        `${dur ? `<span>${esc(dur)}</span>` : ""}` +
        `${from ? `<span>from ${esc(from)}${msgId != null ? ` (#${esc(msgId)})` : ""}</span>` : ""}` +
        `${outcome ? `<span class="pill ${outcomeCls}">${esc(outcome)}</span>` : ""}` +
        `<span class="pill">${h.toolCalls.length} tool${h.toolCalls.length === 1 ? "" : "s"}</span>` +
        `${errCount ? `<span class="pill bad">${errCount} error${errCount === 1 ? "" : "s"}</span>` : ""}</div>` +
        `${promptText ? `<div><p class="dim" style="margin-bottom:4px">delivered</p><div class="prompt">${esc(promptText)}</div></div>` : ""}` +
        `${filesHtml}${diffsHtml}${toolsHtml}${thoughtsHtml}${compHtml}` +
        `${replyText ? `<div><p class="dim" style="margin-bottom:4px">reply</p><div class="reply">${esc(replyText)}</div></div>` : ""}` +
        `</article>`
      );
    })
    .join("");
  return pageShell(`seat ${seat}`, "seats", `${head}${cards}`);
}

function renderSessionsPage(sessions, currentId, { paired = false } = {}) {
  const rows = sessions.length
    ? sessions
        .map(
          (s) =>
            `<div class="card"><div class="row"><div><strong>${esc(s.id)}</strong>${s.label ? ` · ${esc(s.label)}` : ""}${s.id === currentId ? ' <span class="pill warm">this device</span>' : ""} ` +
            `<span class="pill ${s.active ? "ok" : "bad"}">${s.revoked ? "revoked" : s.active ? "active" : "expired"}</span></div>` +
            `${s.active ? `<button type="button" class="danger" data-revoke="${esc(s.id)}">Revoke</button>` : ""}</div>` +
            `<div class="meta"><span>user: ${esc(s.name)}</span><span>signed in: ${esc(fmtUtc(s.created))}</span><span>expires: ${esc(fmtUtc(s.expires))}</span>${s.revoked ? `<span>revoked: ${esc(fmtUtc(s.revoked))}</span>` : ""}</div>` +
            `${s.userAgent ? `<p class="dim" style="font-size:12px">${esc(s.userAgent)}</p>` : ""}</div>`,
        )
        .join("")
    : `<div class="card"><p class="dim">No sessions recorded.</p></div>`;

  const actions = `<div class="row"><h2>Signed-in devices</h2><div style="display:flex;gap:8px"><button type="button" id="signout-one">Sign out this device</button><button type="button" class="danger" id="signout-all">Sign out all devices</button></div></div>`;
  const script = `
document.querySelectorAll('[data-revoke]').forEach(b=>{
  b.onclick=async()=>{
    const id=b.getAttribute('data-revoke');
    const r=await fetch('/api/sessions/'+encodeURIComponent(id)+'/revoke',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
    if(r.ok) location.reload();
  };
});
document.getElementById('signout-one').onclick=async()=>{
  await fetch('/api/signout',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
  location.href='/';
};
document.getElementById('signout-all').onclick=async()=>{
  await fetch('/api/signout',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({all:true})});
  location.href='/';
};
`;
  const note = paired
    ? `<p class="dim">A paired device signs in again with its own key. To keep one out for good, remove it from the house's device list.</p>`
    : "";
  return pageShell("chillacks sessions", "sessions", `${actions}${note}${rows}`, script);
}

function renderPairPage(configured) {
  if (!configured) {
    return pageShell(
      "chillacks pair device",
      "pair",
      `<div class="card"><h2>Pair a device</h2><p class="dim">Device certificate pairing is not configured on this portal.</p><p class="dim">Set <code>CHILLACKS_PAIRING_ADMIN_URL</code> and <code>CHILLACKS_PAIRING_ADMIN_SECRET_FILE</code> on the host to enable 6-digit device approvals.</p></div>`,
    );
  }
  const body = `
    <div class="card">
      <h2>Pair a device</h2>
      <p class="dim">Enter the 6-digit code shown on the device, confirm its name and key fingerprint match your device screen, then approve.</p>
      <form id="pair-lookup-form" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:12px">
        <input id="pair-code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="9" placeholder="123 456" aria-label="6-digit pairing code" style="background:var(--bg);color:var(--ink);border:1px solid var(--line);border-radius:6px;padding:10px 14px;font:600 20px/1.2 ui-monospace,Consolas,monospace;letter-spacing:.12em;width:150px">
        <button type="submit" class="go" id="lookup-btn">Look up</button>
      </form>
      <p id="pair-msg" role="status" style="margin-top:10px"></p>
    </div>
    <div class="card" id="pair-preview" style="display:none">
      <h3 style="margin-top:0">Verify device details</h3>
      <div class="meta"><span>Device:</span><strong id="pv-name"></strong></div>
      <div class="meta"><span>Key fingerprint:</span><code id="pv-fp" style="font-size:16px;font-weight:700;color:var(--warm)"></code></div>
      <div class="meta"><span>App:</span><span id="pv-app"></span><span>Scopes:</span><span id="pv-scopes"></span></div>
      <div class="meta"><span>Expires:</span><span id="pv-exp"></span></div>
      <p class="dim" style="margin-top:8px">Only approve if the key fingerprint above matches the screen of the device in your hand.</p>
      <div style="display:flex;gap:10px;margin-top:12px">
        <button type="button" class="go" id="approve-btn">Approve device</button>
        <button type="button" class="danger" id="reject-btn">Reject</button>
      </div>
    </div>
    <div class="card" id="pair-done" style="display:none">
      <h3 style="margin-top:0;color:var(--ok)">Device paired</h3>
      <div class="meta"><span>Device:</span><strong id="dn-name"></strong></div>
      <div class="meta"><span>Device ID:</span><code id="dn-id"></code></div>
      <div class="meta"><span>Fingerprint:</span><code id="dn-fp"></code></div>
      <div class="meta"><span>Certificate expires:</span><span id="dn-exp"></span></div>
    </div>
  `;
  const script = `
(function(){
  const form=document.getElementById('pair-lookup-form');
  const codeEl=document.getElementById('pair-code');
  const msgEl=document.getElementById('pair-msg');
  const prevEl=document.getElementById('pair-preview');
  const doneEl=document.getElementById('pair-done');
  const approveBtn=document.getElementById('approve-btn');
  const rejectBtn=document.getElementById('reject-btn');
  let active=null;
  function setMsg(text, isErr){
    msgEl.textContent=text||'';
    msgEl.className=isErr?'err':'dim';
  }
  function fmtIso(ms){
    if(!ms) return '';
    try{ return new Date(ms).toISOString().replace('T',' ').slice(0,19)+'Z'; }catch{ return String(ms); }
  }
  form.addEventListener('submit', async (ev)=>{
    ev.preventDefault();
    prevEl.style.display='none';
    doneEl.style.display='none';
    active=null;
    const code=String(codeEl.value||'').replace(/[\\s-]+/g,'');
    if(!/^[0-9]{6}$/.test(code)){
      setMsg('Enter a 6-digit numeric code.', true);
      return;
    }
    setMsg('Looking up code...', false);
    try{
      const r=await fetch('/api/pair/lookup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code})});
      const j=await r.json().catch(()=>({}));
      if(!r.ok){
        setMsg(j.message||j.error||('Lookup failed ('+r.status+')'), true);
        return;
      }
      active={pair_id:j.pair_id,code};
      document.getElementById('pv-name').textContent=j.device_name||'';
      document.getElementById('pv-fp').textContent=j.fingerprint||'';
      document.getElementById('pv-app').textContent=j.app||'';
      document.getElementById('pv-scopes').textContent=Array.isArray(j.scopes)?j.scopes.join(', '):'';
      document.getElementById('pv-exp').textContent=fmtIso(j.expires_at);
      setMsg('', false);
      prevEl.style.display='block';
    }catch(err){
      setMsg('Could not reach pairing service.', true);
    }
  });
  approveBtn.onclick=async()=>{
    if(!active) return;
    approveBtn.disabled=true;
    rejectBtn.disabled=true;
    setMsg('Approving device...', false);
    try{
      const r=await fetch('/api/pair/approve',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(active)});
      const j=await r.json().catch(()=>({}));
      if(!r.ok){
        setMsg(j.message||j.error||('Approve failed ('+r.status+')'), true);
        approveBtn.disabled=false;
        rejectBtn.disabled=false;
        return;
      }
      prevEl.style.display='none';
      document.getElementById('dn-name').textContent=j.device_name||'';
      document.getElementById('dn-id').textContent=j.device_id||'';
      document.getElementById('dn-fp').textContent=j.fingerprint||'';
      document.getElementById('dn-exp').textContent=fmtIso(j.not_after);
      doneEl.style.display='block';
      codeEl.value='';
      active=null;
      setMsg('Approved. Your device will receive its certificate automatically.', false);
    }catch{
      setMsg('Approve request failed.', true);
    }finally{
      approveBtn.disabled=false;
      rejectBtn.disabled=false;
    }
  };
  rejectBtn.onclick=async()=>{
    if(!active) return;
    approveBtn.disabled=true;
    rejectBtn.disabled=true;
    try{
      const r=await fetch('/api/pair/reject',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(active)});
      const j=await r.json().catch(()=>({}));
      if(!r.ok){
        setMsg(j.message||j.error||('Reject failed ('+r.status+')'), true);
      }else{
        prevEl.style.display='none';
        codeEl.value='';
        active=null;
        setMsg('Pairing request rejected.', false);
      }
    }catch{
      setMsg('Reject request failed.', true);
    }finally{
      approveBtn.disabled=false;
      rejectBtn.disabled=false;
    }
  };
})();
`;
  return pageShell("chillacks pair device", "pair", body, script);
}

// --- Main room page (uses textContent only; root-relative URLs) -------------

const ROOM_PAGE = /* html */ `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>chillacks</title>
<style>
  :root{
    --bg:#131217; --panel:#1b1a21; --line:#2a2833; --ink:#e8e2d9; --dim:#8d8798;
    --warm:#e0a458; --me:#7fc9a8; --dm:#c9a8e0; --ack:#5f5a6e; --all:#6e9fc9; --bad:#e07a74;
  }
  *{box-sizing:border-box;margin:0}
  body{background:var(--bg);color:var(--ink);font:14px/1.45 ui-sans-serif,system-ui,sans-serif;
       height:100dvh;display:flex;flex-direction:column}
  header{display:flex;gap:8px;align-items:center;padding:8px 12px;border-bottom:1px solid var(--line);
         flex-wrap:wrap;background:var(--panel)}
  header h1{font-size:14px;letter-spacing:.14em;color:var(--warm);font-weight:600;margin-right:4px}
  header nav{display:flex;gap:6px;align-items:center;margin-right:6px}
  header nav a{color:var(--dim);font-size:12.5px;text-decoration:none;padding:2px 8px;border:1px solid transparent;border-radius:999px}
  header nav a.on{color:var(--ink);border-color:var(--warm)}
  .chip{border:1px solid var(--line);border-radius:999px;padding:2px 10px;font-size:12px;
        color:var(--dim);cursor:pointer;background:none;font-family:inherit}
  main{flex:1;display:flex;min-height:0}
  #side{width:260px;flex:none;border-right:1px solid var(--line);padding:8px 6px 16px;overflow-y:auto;
        background:var(--panel);font-size:13px}
  #side h2{font-size:10.5px;letter-spacing:.14em;color:var(--dim);margin:14px 6px 4px;font-weight:600}
  .crow{padding:4px 8px;border-radius:6px;cursor:pointer;outline:none}
  .crow:hover,.crow:focus-visible{background:#24222b}
  .crow.on{background:#2c2934;box-shadow:inset 2px 0 0 var(--warm)}
  .crow .top{display:flex;gap:6px;align-items:center}
  .crow .name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .crow .sub{color:var(--dim);font-size:11px;margin-left:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .crow.dim .name{color:#bdb6c6}
  .dot{width:10px;font-size:10px;color:var(--dim)}.dot.live{color:var(--me)}
  .n{background:var(--warm);color:#131217;border-radius:999px;font-size:10.5px;font-weight:700;padding:0 6px}
  .crow.dim .n{background:var(--ack);color:var(--ink)}
  .tiny{font-size:10.5px;padding:1px 6px;border-radius:4px}
  .linkish{background:none;border:none;color:var(--dim);font:inherit;font-size:12px;cursor:pointer;padding:4px 8px;text-align:left}
  .linkish:hover{color:var(--ink)}
  #newgroup{display:flex;gap:4px;margin:4px 6px}
  #newgroup input{flex:1;min-width:0}
  #side ul{list-style:none;margin:0 8px}
  #side li{padding:1.5px 0}
  #side li .sub{color:var(--dim);font-size:11px}
  #conv{flex:1;display:flex;flex-direction:column;min-width:0}
  #chead{padding:8px 14px;border-bottom:1px solid var(--line);display:flex;flex-direction:column;gap:2px}
  #ctitle{font-weight:600}
  #csub,#cextra{font-size:12px;color:var(--dim);overflow-wrap:anywhere}
  #cextra a{color:var(--warm);cursor:pointer}
  #feed{flex:1;overflow-y:auto;padding:10px 12px 4px}
  .msg{padding:5px 8px;border-radius:6px;margin-bottom:2px}
  .msg:hover{background:var(--panel)}
  .meta{font:11px ui-monospace,monospace;color:var(--dim);display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}
  .meta .from{color:var(--ink);font-weight:600}
  .meta .from.me{color:var(--me)}
  .badge{border-radius:4px;padding:0 6px;font-size:10px;letter-spacing:.06em}
  .text{white-space:pre-wrap;overflow-wrap:anywhere;margin-top:1px}
  .msg.ack{opacity:.55}.msg.ack .text{font-style:italic}
  .msg[data-reactable="1"]{cursor:pointer}
  .react-btn{margin-left:auto;padding:1px 7px;min-height:24px;font-size:12px;line-height:1;border-radius:999px;
             color:var(--dim);background:transparent;border:1px solid transparent;opacity:.4}
  .msg:hover .react-btn,.msg:focus-within .react-btn,.react-btn[aria-expanded="true"]{opacity:1;border-color:var(--line)}
  @media (hover:none){.react-btn{opacity:.8}}
  .reacts{display:flex;flex-wrap:wrap;gap:5px;margin-top:4px}
  .reacts:empty{display:none}
  .rbadge{display:inline-flex;align-items:center;gap:4px;min-height:30px;padding:3px 9px;border-radius:999px;
          font-size:13px;line-height:1.1;background:var(--panel);border:1px solid var(--line);color:var(--ink);
          user-select:none;-webkit-user-select:none;touch-action:manipulation}
  .rbadge:hover,.rbadge:focus-visible{border-color:var(--dim)}
  .rbadge.mine{border-color:var(--warm);background:#2a231c;color:var(--warm)}
  .picker{display:flex;flex-wrap:wrap;gap:4px;margin-top:5px;padding:4px;border-radius:10px;
          background:var(--panel);border:1px solid var(--line);max-width:100%;width:fit-content}
  .picker button{min-width:40px;min-height:40px;padding:4px;font-size:18px;line-height:1;border-radius:8px;
                 border:1px solid transparent;background:transparent}
  .picker button:hover,.picker button:focus-visible{background:#2c2934;border-color:var(--line)}
  .picker button.picked{border-color:var(--warm);background:#2a231c}
  .rtip{position:fixed;z-index:10;max-width:calc(100vw - 24px);padding:4px 9px;border-radius:6px;
        background:#24222b;border:1px solid var(--line);color:var(--ink);font-size:12px;pointer-events:none;
        box-shadow:0 4px 12px #000a;overflow-wrap:anywhere}
  footer{display:flex;flex-direction:column;gap:4px;padding:8px 12px;border-top:1px solid var(--line);background:var(--panel)}
  #who{font-size:12px;color:var(--dim)}
  #who.join{color:var(--warm)}
  .compose{display:flex;gap:6px}
  #err{font-size:12px;color:var(--bad)}
  select,input,textarea,button{background:var(--bg);color:var(--ink);border:1px solid var(--line);
        border-radius:6px;font:inherit;padding:6px 8px}
  textarea{flex:1;resize:none;height:38px;max-height:min(160px,35dvh)}
  .compose button{align-self:flex-end;height:38px}
  button{cursor:pointer}
  button.warm{border-color:var(--warm);color:var(--warm)}
  :focus-visible{outline:2px solid var(--warm);outline-offset:1px}
  #drawer,#scrim{display:none}
  @media (max-width:720px){
    #side{position:fixed;left:0;top:41px;bottom:0;width:84vw;max-width:300px;transform:translateX(-100%);
          transition:transform .18s;z-index:3;box-shadow:4px 0 18px #0008}
    #side.open{transform:none}
    #side.open~#scrim{display:block;position:fixed;inset:41px 0 0;background:#0008;z-index:2}
    #drawer{display:inline-block}
  }
  @media (prefers-reduced-motion:reduce){#side{transition:none}}
</style>
<header>
  <button class="chip" id="drawer" aria-label="conversations" aria-controls="side" aria-expanded="false">&#9776;</button>
  <h1>CHILLACKS</h1>
  <nav><a href="/" class="on">Room</a><a href="/seats">Seats</a><a href="/pair">Pair</a><a href="/sessions">Sessions</a></nav>
</header>
<main>
  <nav id="side" aria-label="conversations">
    <div id="all-row"></div>
    <h2>DIRECT MESSAGES</h2><div id="dms"></div>
    <h2>CHANNELS</h2><div id="chans"></div>
    <div id="newgroup"><input id="gname" placeholder="join or start a channel" aria-label="channel name"><button id="gjoin">join</button></div>
    <h2>BETWEEN AGENTS</h2><div id="agents"></div>
    <h2>CLAIMS</h2><ul id="claims"></ul>
  </nav>
  <div id="scrim"></div>
  <section id="conv">
    <div id="chead"><div id="ctitle"></div><div id="csub"></div><div id="cextra"></div></div>
    <div id="feed" aria-live="polite"></div>
    <footer>
      <div id="who"></div>
      <div class="compose">
        <textarea id="text" aria-label="message" placeholder="message... (Shift+Enter sends)" rows="1"></textarea>
        <button class="warm" id="send">send</button>
      </div>
      <div id="err" role="status"></div>
    </footer>
  </section>
</main>
<script>
${CLIENT_LIB}
const $=s=>document.querySelector(s);
const el=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!=null)e.textContent=text;return e;};
const DOT=" "+String.fromCharCode(183)+" ";
let ME="michael";
// a channel may be named like a built-in ("constructor"), so only the roster's own names count
const chanMembers=c=>roster.channels&&Object.hasOwn(roster.channels,c)?roster.channels[c]:null;
let convs=new Map(), seats=[], roster={members:[],seats:{},channels:{},status:{},claims:{}};
let current=null, loading=false, pending=[], oldestId=null, newestId=0;
const rendered=new Set();
const expanded=new Set();
const reactionsByRef=new Map();
let openPickerRef=null, openTipEl=null, tipTarget=null;
const LS={
  get(k,d){try{const v=localStorage.getItem("chillacks."+k);return v?JSON.parse(v):d;}catch(e){return d;}},
  set(k,v){try{localStorage.setItem("chillacks."+k,JSON.stringify(v));}catch(e){}}
};
let readMap=LS.get("read",null);
const backMap=LS.get("back",{});
const seatCache=LS.get("seats",{});

const hasMe=key=>convMembers(key).includes(ME);
const online=()=>new Set(roster.members||[]);
const dmKey=n=>convKey({from:ME,to:n});
function labelFor(key){
  const k=convKind(key);
  if(k==="all") return "All";
  if(k==="channel") return key;
  const others=convMembers(key).filter(n=>n!==ME);
  if(!hasMe(key)) return convMembers(key).join(", ");
  return others.length?others.join(", "):ME;
}
function seatInfo(n){
  const s=roster.seats&&roster.seats[n];
  if(s&&(s.box||s.client)&&JSON.stringify(seatCache[n])!==JSON.stringify({box:s.box,client:s.client})){
    seatCache[n]={box:s.box,client:s.client}; LS.set("seats",seatCache);
  }
  return seatCache[n]||null;
}
const where=n=>{const i=seatInfo(n);return i?[i.box,i.client].filter(Boolean).join(DOT):"";};
function unreadOf(key){return unreadCount(convs.get(key),readMap?readMap[key]:0);}
function markRead(key){const c=convs.get(key);if(!c||!readMap)return;if(readMap[key]!==c.last_id){readMap[key]=c.last_id;LS.set("read",readMap);}}

function rowEl(key,text,o){
  o=o||{};
  const r=el("div","crow"+(key===current?" on":"")+(o.dim?" dim":""));
  r.tabIndex=0; r.setAttribute("role","button"); r.dataset.key=key;
  const top=el("div","top");
  if(o.dot!=null){const d=el("span","dot"+(o.dot?" live":""),String.fromCharCode(o.dot?9679:9675));d.title=o.dot?"online":"offline";top.append(d);}
  top.append(el("span","name",text));
  const n=unreadOf(key);
  if(n){const b=el("span","n",n>=TAIL_MAX?TAIL_MAX+"+":String(n));b.title=n+" unread";top.append(b);}
  if(o.extra) top.append(o.extra);
  r.append(top);
  if(o.sub) r.append(el("div","sub",o.sub));
  if(o.title) r.title=o.title;
  r.onclick=()=>openConv(key);
  r.onkeydown=e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();openConv(key);}};
  return r;
}
function folded(name,fresh,old,make){
  const out=fresh.map(make);
  if(old.length){
    const open=expanded.has(name);
    const b=el("button","linkish",(open?"hide older":"show older")+" ("+old.length+")");
    b.onclick=()=>{open?expanded.delete(name):expanded.add(name);renderSide();};
    out.push(b);
    if(open) for(const x of old) out.push(make(x));
  }
  return out;
}
function renderSide(){
  const on=online(), nowMs=Date.now();
  $("#all-row").replaceChildren(rowEl("all","All"));
  // Direct messages: group DMs with you, newest first, then one row per seat ever seen, online first.
  const mine=[...convs.values()].filter(c=>c.kind==="group"&&hasMe(c.key)).sort((a,b)=>b.last_id-a.last_id);
  const names=new Map();
  for(const s of seats) names.set(s.name,s.last_ts);
  for(const n of on) if(!names.has(n)) names.set(n,new Date(nowMs).toISOString());
  for(const c of convs.values()) if(c.kind==="dm"&&hasMe(c.key)) for(const n of c.members) if(!names.has(n)) names.set(n,c.last_ts);
  names.delete(ME); names.delete("chillacks");
  const seatRows=[...names].map(([name,ts])=>{const c=convs.get(dmKey(name));return {name,ts:(c&&c.last_ts&&(!ts||c.last_ts>ts))?c.last_ts:ts};});
  const live=seatRows.filter(s=>on.has(s.name)).sort((a,b)=>a.name.localeCompare(b.name));
  const rest=foldIdle(seatRows.filter(s=>!on.has(s.name)),nowMs,s=>s.ts);
  const seatRow=s=>{const st=roster.status&&roster.status[s.name];return rowEl(dmKey(s.name),s.name,{dot:on.has(s.name),sub:where(s.name),title:st&&st.text?st.text:""});};
  $("#dms").replaceChildren(
    ...mine.map(c=>rowEl(c.key,labelFor(c.key),{sub:"group of "+c.members.length})),
    ...live.map(seatRow),
    ...folded("dms",rest.fresh,rest.old,seatRow));
  // Channels: the working groups the hub has now, and any the archive remembers.
  const chans=new Map();
  for(const c of convs.values()) if(c.kind==="channel") chans.set(c.key.slice(1),c.last_ts);
  for(const c of Object.keys(roster.channels||{})) if(!chans.has(c)) chans.set(c,new Date(nowMs).toISOString());
  const live2=[...chans].filter(([c])=>chanMembers(c)).map(([c,ts])=>({c,ts}));
  const gone=foldIdle([...chans].filter(([c])=>!chanMembers(c)).map(([c,ts])=>({c,ts})),nowMs,x=>x.ts);
  const chanRow=x=>{
    const mem=chanMembers(x.c)||[];
    const joined=mem.includes(ME);
    const b=el("button","tiny",joined?"leave":"join");
    b.onclick=e=>{e.stopPropagation();channelAction(joined?"leave":"join",x.c);};
    return rowEl("#"+x.c,"# "+x.c,{sub:mem.length?mem.length+" member"+(mem.length===1?"":"s"):"no members now",extra:b});
  };
  $("#chans").replaceChildren(...live2.sort((a,b)=>a.c.localeCompare(b.c)).map(chanRow),...folded("chans",gone.fresh,gone.old,chanRow));
  // Between agents: one row per set of seats that talked without you, newest first.
  const ag=foldIdle([...convs.values()].filter(c=>(c.kind==="dm"||c.kind==="group")&&!hasMe(c.key)),nowMs,c=>c.last_ts);
  const agRow=c=>rowEl(c.key,c.members.join(", "),{dim:true,sub:c.count+" message"+(c.count===1?"":"s")});
  $("#agents").replaceChildren(...folded("agents",ag.fresh,ag.old,agRow));
  $("#claims").replaceChildren(...Object.entries(roster.claims||{}).map(([r0,c])=>{const li=el("li",null,r0);li.append(el("div","sub","held by "+c.by));return li;}));
}
let convsTimer=null;
function scheduleConvs(){clearTimeout(convsTimer);convsTimer=setTimeout(()=>{loadConvs().then(()=>{renderSide();renderHead();}).catch(()=>{});},1500);}
let sideQueued=false;
function scheduleSide(){if(sideQueued)return;sideQueued=true;setTimeout(()=>{sideQueued=false;renderSide();},120);}

function scopeOf(m){
  if(m.kind==="ack") return "ack";
  if(Array.isArray(m.group)) return "group";
  if(m.to) return "dm";
  if(m.channel) return "#"+m.channel;
  return "#all";
}
function badgeColor(s){
  if(s==="#all") return "var(--all)";
  if(s==="dm"||s==="group") return "var(--dm)";
  if(s==="ack") return "var(--ack)";
  let h=0; for(const c of s) h=(h*31+c.charCodeAt(0))%360;
  return "hsl("+h+" 45% 62%)";
}
function hideTip(){if(openTipEl){openTipEl.remove();openTipEl=null;tipTarget=null;}}
function showTip(anchor,text){
  hideTip();
  if(!anchor||!text) return;
  const tip=el("div","rtip",text);
  tip.setAttribute("role","tooltip");
  document.body.append(tip);
  const r=anchor.getBoundingClientRect(), tr=tip.getBoundingClientRect();
  const left=Math.max(12,Math.min(r.left,window.innerWidth-tr.width-12));
  const top=r.top-tr.height-6>=8?r.top-tr.height-6:Math.min(window.innerHeight-tr.height-8,r.bottom+6);
  tip.style.left=left+"px"; tip.style.top=top+"px";
  openTipEl=tip; tipTarget=anchor;
}
function mergeReactionsObj(obj){
  if(!obj||typeof obj!=="object") return;
  for(const [k,byEm] of Object.entries(obj)){
    const ref=Number(k); if(!Number.isFinite(ref)||ref<=0||!byEm||typeof byEm!=="object") continue;
    let m=reactionsByRef.get(ref);
    if(!m) reactionsByRef.set(ref,(m=new Map()));
    for(const [em,list] of Object.entries(byEm)){
      if(!REACT_EMOJIS.includes(em)||!Array.isArray(list)) continue;
      let s=m.get(em); if(!s) m.set(em,(s=new Set()));
      for(const who of list) if(who) s.add(String(who));
    }
  }
}
function closePicker(refocus){
  const prevRef=openPickerRef;
  openPickerRef=null;
  const p=$("#feed .picker"); if(p) p.remove();
  if(prevRef!=null){
    const btn=document.querySelector('.msg[data-id="'+prevRef+'"] .react-btn');
    if(btn){btn.setAttribute("aria-expanded","false"); if(refocus) btn.focus();}
  }
}
async function sendReact(ref,emoji,remove){
  $("#err").textContent="";
  try{
    const r=await fetch("/react",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({ref:ref,emoji:emoji,remove:Boolean(remove)})});
    if(r.status===401){location.reload();return;}
    let j={}; try{j=await r.json();}catch(e){}
    if(!r.ok){$("#err").textContent="reaction not saved: "+(j.error||("status "+r.status));return;}
    applyReaction(reactionsByRef,{kind:"react",ref:ref,from:ME,emoji:emoji,remove:Boolean(remove)});
    renderReactsFor(ref);
  }catch(e){$("#err").textContent="reaction failed";}
}
function togglePicker(msgDiv,focusFirst){
  if(!msgDiv||msgDiv.dataset.reactable!=="1") return;
  const ref=Number(msgDiv.dataset.id);
  const wasOpen=openPickerRef===ref;
  closePicker(false);
  if(wasOpen) return;
  openPickerRef=ref;
  const trigger=msgDiv.querySelector(".react-btn");
  if(trigger) trigger.setAttribute("aria-expanded","true");
  const bar=el("div","picker");
  bar.setAttribute("role","toolbar");
  bar.setAttribute("aria-label","React to message #"+ref);
  const byEm=reactionsByRef.get(ref);
  const btns=[];
  for(const em of REACT_EMOJIS){
    const mine=Boolean(byEm&&byEm.get(em)&&byEm.get(em).has(ME));
    const b=el("button",mine?"picked":"",em);
    b.type="button";
    b.setAttribute("aria-label",(mine?"Remove ":"Add ")+em+" reaction");
    b.setAttribute("aria-pressed",String(mine));
    b.onclick=e=>{e.stopPropagation();closePicker(false);sendReact(ref,em,mine);};
    bar.append(b); btns.push(b);
  }
  bar.addEventListener("keydown",e=>{
    const idx=btns.indexOf(document.activeElement);
    if(e.key==="ArrowRight"){e.preventDefault();btns[(idx+1+btns.length)%btns.length].focus();}
    else if(e.key==="ArrowLeft"){e.preventDefault();btns[(idx-1+btns.length)%btns.length].focus();}
    else if(e.key==="Escape"){e.preventDefault();e.stopPropagation();closePicker(true);}
  });
  msgDiv.append(bar);
  bar.scrollIntoView({block:"nearest"}); // on the newest message it would open below the visible part
  if(focusFirst&&btns.length) btns[0].focus();
}
function renderReactsFor(ref){
  const box=document.querySelector('.reacts[data-ref="'+ref+'"]');
  if(!box) return;
  const msgDiv=box.closest(".msg");
  const reactable=Boolean(msgDiv&&msgDiv.dataset.reactable==="1");
  const byEm=reactionsByRef.get(Number(ref));
  const feed=$("#feed"), atBottom=feed.scrollHeight-feed.scrollTop-feed.clientHeight<60;
  box.replaceChildren();
  if(!byEm||!byEm.size) return;
  for(const em of REACT_EMOJIS){
    const set=byEm.get(em);
    if(!set||!set.size) continue;
    const actors=[...set];
    const mine=set.has(ME);
    const who=em+" "+actors.join(", ");
    const b=el("button","rbadge"+(mine?" mine":""),em+" "+actors.length);
    b.type="button";
    b.dataset.emoji=em;
    b.title=who;
    b.setAttribute("aria-label",who+(mine?" (tap to remove)":""));
    b.setAttribute("aria-pressed",String(mine));
    let lpTimer=null, lpFired=false, sx=0, sy=0;
    b.addEventListener("pointerenter",e=>{if(e.pointerType==="mouse")showTip(b,who);}); // on touch, a long press shows it
    b.addEventListener("pointerleave",e=>{if(e.pointerType==="mouse"&&tipTarget===b)hideTip();});
    b.addEventListener("focus",()=>{if(b.matches(":focus-visible"))showTip(b,who);});
    b.addEventListener("blur",()=>{if(tipTarget===b)hideTip();});
    b.addEventListener("pointerdown",e=>{
      lpFired=false; sx=e.clientX; sy=e.clientY;
      clearTimeout(lpTimer);
      lpTimer=setTimeout(()=>{lpFired=true;showTip(b,who);},450);
    });
    b.addEventListener("pointermove",e=>{
      if(lpTimer&&(Math.abs(e.clientX-sx)>8||Math.abs(e.clientY-sy)>8)){clearTimeout(lpTimer);lpTimer=null;}
    });
    const clearLp=()=>{if(lpTimer){clearTimeout(lpTimer);lpTimer=null;}};
    b.addEventListener("pointerup",clearLp);
    b.addEventListener("pointercancel",clearLp);
    b.addEventListener("contextmenu",e=>{e.preventDefault();showTip(b,who);});
    b.onclick=e=>{
      e.stopPropagation();
      if(lpFired){lpFired=false;return;}
      hideTip();
      if(mine) sendReact(Number(ref),em,true);
      else if(reactable) sendReact(Number(ref),em,false);
      else showTip(b,who);
    };
    box.append(b);
  }
  if(atBottom) feed.scrollTop=feed.scrollHeight; // a badge under the newest message stays in view
}
function msgRow(m){
  if(!m||m.kind==="react"||ackReactionEmoji(m)) return null;
  const s=scopeOf(m);
  const reactable=canSeeMessage(ME,m);
  const div=el("div","msg"+(m.kind==="ack"?" ack":""));
  div.dataset.id=m.id;
  div.dataset.reactable=reactable?"1":"0";
  const meta=el("div","meta");
  meta.append(el("span",null,(m.ts||"").slice(11,19)),el("span","from"+(m.from===ME?" me":""),m.from));
  if(current==="all"||m.kind){
    const label=s==="group"?"-> "+m.group.join(", "):m.to?(s==="ack"?"ack #"+m.ref+" -> "+m.to:"-> "+m.to):(m.kind&&m.kind!=="ack"?m.kind:s);
    const b=el("span","badge",label);b.style.color=badgeColor(s);b.style.border="1px solid "+badgeColor(s);meta.append(b);
  }
  const id=el("span",null,"#"+m.id);id.style.opacity=.5;meta.append(id);
  if(reactable){
    const rb=el("button","react-btn","+");
    rb.type="button";
    rb.title="React";
    rb.setAttribute("aria-label","React to message #"+m.id);
    rb.setAttribute("aria-expanded","false");
    rb.onclick=e=>{e.stopPropagation();togglePicker(div,e.detail===0);};
    meta.append(rb);
    div.onclick=e=>{
      if(e.target.closest("button,a,.picker,.rbadge")) return;
      const sel=window.getSelection&&window.getSelection();
      if(sel&&String(sel).trim()) return;
      togglePicker(div,false);
    };
  }
  const reacts=el("div","reacts");
  reacts.dataset.ref=m.id;
  div.append(meta,el("div","text",m.text),reacts);
  return div;
}
function appendLive(m){
  if(!m||m.kind==="react"||ackReactionEmoji(m)) return;
  if(rendered.has(m.id)||m.id<=newestId) return;
  rendered.add(m.id); newestId=m.id;
  const row=msgRow(m); if(!row) return;
  const feed=$("#feed");
  const atBottom=feed.scrollHeight-feed.scrollTop-feed.clientHeight<60;
  feed.append(row);
  renderReactsFor(m.id);
  if(atBottom||m.from===ME) feed.scrollTop=feed.scrollHeight;
}

function renderHead(){
  const key=current, k=convKind(key);
  $("#ctitle").textContent=k==="channel"?key:labelFor(key);
  let sub="";
  const extra=[];
  if(k==="all") sub="Everything sent in the room. A message here goes to #all, everyone.";
  else if(k==="channel"){const mem=chanMembers(key.slice(1))||[];sub=mem.length?"members: "+mem.join(", "):"no members now";}
  else if(!hasMe(key)) sub="Between agents. Read only until you write; your message starts a group DM with them.";
  else if(k==="dm"){
    const n=convMembers(key).filter(x=>x!==ME)[0]||ME;
    sub=[online().has(n)?"online":"offline",where(n)].filter(Boolean).join(DOT);
    const st=roster.status&&roster.status[n]; if(st&&st.text) sub+=" | status: "+st.text;
  } else {
    sub="Group DM: "+listNames(convMembers(key).map(n=>n===ME?"you":n));
    const c=convs.get(key);
    if(c&&c.replies) extra.push(el("span",null,"Seat replies since you started it: "+c.replies.group+" to the whole group, "+c.replies.direct+" only to you."));
  }
  if(backMap[key]){
    const a=el("a",null,"back to "+labelFor(backMap[key]));
    a.tabIndex=0; a.onclick=()=>openConv(backMap[key]);
    a.onkeydown=e=>{if(e.key==="Enter")openConv(backMap[key]);};
    extra.unshift(a);
  }
  $("#csub").textContent=sub;
  const x=$("#cextra"); x.replaceChildren();
  extra.forEach((e,i)=>{if(i)x.append(el("span",null," | "));x.append(e);});
}
function renderWho(){
  const t=sendTargetFor(current,ME);
  const w=$("#who"); w.textContent=t.label; w.className=t.join?"join":"";
  $("#send").disabled=Boolean(t.over);
}

// The message box grows with its lines, up to its max-height, and shrinks back after a send.
function growText(){
  const t=$("#text"); t.style.height="";
  if(t.scrollHeight>t.clientHeight)t.style.height=t.scrollHeight+t.offsetHeight-t.clientHeight+"px";
}

function setDrawer(open){
  $("#side").classList.toggle("open",open);
  $("#drawer").setAttribute("aria-expanded",String(open));
}

async function openConv(key){
  current=key; LS.set("open",key);
  closePicker(false); hideTip();
  rendered.clear(); oldestId=null; newestId=0; pending=[];
  $("#feed").replaceChildren(); $("#err").textContent="";
  setDrawer(false);
  renderHead(); renderWho(); renderSide();
  await loadPage(false);
  if(current===key){markRead(key);renderSide();}
}
async function loadPage(earlier){
  const key=current;
  loading=true;
  try{
    const q=new URLSearchParams({conv:key,limit:"100"});
    if(earlier&&oldestId!=null) q.set("before",String(oldestId));
    const r=await fetch("/history?"+q.toString());
    if(r.status===401){location.reload();return;}
    const j=await r.json();
    if(key!==current) return;
    mergeReactionsObj(j.reactions||{});
    const feed=$("#feed");
    const msgs=(j.messages||[]).filter(m=>!rendered.has(m.id));
    msgs.forEach(m=>rendered.add(m.id));
    if(msgs.length){oldestId=Math.min(oldestId==null?Infinity:oldestId,msgs[0].id);newestId=Math.max(newestId,msgs[msgs.length-1].id);}
    const old=$("#more"); if(old) old.remove();
    const nodes=msgs.map(msgRow).filter(Boolean);
    if(earlier){const h=feed.scrollHeight;feed.prepend(...nodes);feed.scrollTop=feed.scrollHeight-h;}
    else{feed.append(...nodes);feed.scrollTop=feed.scrollHeight;}
    for(const m of msgs) renderReactsFor(m.id);
    if(j.more){const b=el("button","linkish","load earlier");b.id="more";b.onclick=()=>loadPage(true);feed.prepend(b);}
  }catch(e){$("#err").textContent="could not load this conversation";}
  finally{
    if(key===current){loading=false;const p=pending;pending=[];p.forEach(appendLive);}
  }
}

function onEvent(m){
  if(!m||m.id==null) return;
  if(m.kind==="react"){
    applyReaction(reactionsByRef,m);
    renderReactsFor(m.ref);
    return;
  }
  const ackEm=ackReactionEmoji(m);
  if(ackEm){
    applyReaction(reactionsByRef,m);
    renderReactsFor(m.ref);
  }
  const key=convKey(m);
  for(const k of key==="all"?["all"]:["all",key]){
    let c=convs.get(k);
    if(!c){c=newConv(k);convs.set(k,c);}
    bumpConv(c,m,ME);
  }
  if(m.from&&m.from!==ME){const s=seats.find(x=>x.name===m.from);if(s)s.last_ts=m.ts;else seats.push({name:m.from,last_ts:m.ts});}
  // a conversation you are in: refetch the index soon, for the group reply counts the server keeps
  if(convMembers(key).includes(ME)) scheduleConvs();
  if(!ackEm&&(current==="all"||current===key)){
    if(loading) pending.push(m); else appendLive(m);
    if(document.visibilityState==="visible") markRead(current);
  }
  scheduleSide();
}

async function loadConvs(){
  const r=await fetch("/conversations");
  if(r.status===401){location.reload();return;}
  const j=await r.json();
  ME=j.me||ME;
  convs=new Map((j.convs||[]).map(c=>[c.key,c]));
  seats=j.seats||[];
  if(!readMap){readMap={};for(const c of convs.values())readMap[c.key]=c.last_id;LS.set("read",readMap);}
}
async function state(){
  try{
    const r=await fetch("/state");
    if(r.status===401){location.reload();return;}
    roster=await r.json(); ME=roster.me||ME;
    scheduleSide(); renderHead();
  }catch(e){}
}
async function channelAction(action,c){
  await fetch("/channel",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({action:action,channel:c})});
  state();
}
async function send(){
  const text=$("#text").value.trim(); if(!text) return;
  const from=current, t=sendTargetFor(from,ME);
  if(t.over){$("#err").textContent=t.label;return;}
  $("#err").textContent="";
  const r=await fetch("/send",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(Object.assign({text:text},t.body))});
  if(r.status===401){location.reload();return;}
  let j={}; try{j=await r.json();}catch(e){}
  if(!r.ok){$("#err").textContent="not sent: "+(j.error||("status "+r.status));return;}
  $("#text").value=""; growText();
  if(t.join){
    const nk=convKey({from:ME,to:t.body.to,group:j.group});
    backMap[nk]=from; LS.set("back",backMap);
    openConv(nk);
  }
}
$("#send").onclick=send;
// Enter is a new line and Shift+Enter sends: a phone keyboard has no Shift+Enter, so there the send button sends.
$("#text").addEventListener("keydown",e=>{if(e.key==="Enter"&&e.shiftKey&&!e.isComposing){e.preventDefault();send();}});
$("#text").addEventListener("input",growText);
$("#gjoin").onclick=async()=>{const c=$("#gname").value.trim();if(!c)return;await channelAction("join",c);$("#gname").value="";};
$("#drawer").onclick=()=>setDrawer(!$("#side").classList.contains("open"));
// On a phone, a tap anywhere outside the open drawer closes it. #scrim covers the messages, so that tap does nothing else.
document.addEventListener("click",e=>{
  if($("#side").classList.contains("open")&&!e.target.closest("#side,#drawer"))setDrawer(false);
  if(openPickerRef!=null&&!e.target.closest(".picker,.msg"))closePicker(false);
  if(openTipEl&&!e.target.closest(".rbadge"))hideTip();
});
document.addEventListener("keydown",e=>{
  if(e.key==="Escape"){
    if(openTipEl) hideTip();
    if(openPickerRef!=null){closePicker(true);return;}
    if($("#side").classList.contains("open")){setDrawer(false);$("#drawer").focus();}
  }
});
document.addEventListener("visibilitychange",()=>{if(document.visibilityState==="visible"&&current){markRead(current);renderSide();}});

(async()=>{
  await state();
  try{await loadConvs();}catch(e){}
  const start=LS.get("open","all");
  await openConv(convs.has(start)||convKind(start)!=="all"?start:"all");
  let opened=false;
  const es=new EventSource("/events");
  es.onopen=()=>{if(opened){loadConvs().then(()=>{renderSide();renderHead();}).catch(()=>{});}opened=true;};
  es.onmessage=e=>{try{onEvent(JSON.parse(e.data));}catch(x){}};
  setInterval(state,5000);
  setInterval(()=>{loadConvs().then(()=>{renderSide();renderHead();}).catch(()=>{});},60000);
})();
</script>`;

// --- Helpers ----------------------------------------------------------------

function readTokenFromFile(tokensFile, me) {
  try {
    const raw = JSON.parse(fs.readFileSync(tokensFile, "utf8"))[me];
    const t = typeof raw === "string" ? raw : raw && typeof raw.token === "string" ? raw.token : "";
    if (t.length >= 16) return t;
  } catch {}
  return null;
}

function collectReadableTokens(tokensFile, speakingToken) {
  const set = new Set();
  if (typeof speakingToken === "string" && speakingToken.length >= 12) set.add(speakingToken);
  if (tokensFile) {
    try {
      const parsed = JSON.parse(fs.readFileSync(tokensFile, "utf8"));
      if (parsed && typeof parsed === "object") {
        for (const val of Object.values(parsed)) {
          const t = typeof val === "string" ? val : val && typeof val.token === "string" ? val.token : "";
          if (t.length >= 12) set.add(t);
        }
      }
    } catch {}
  }
  return [...set].sort((a, b) => b.length - a.length);
}

function redactText(str, secrets) {
  let out = String(str);
  for (const s of secrets) {
    if (s && out.includes(s)) out = out.split(s).join("[REDACTED]");
  }
  return out;
}

function redactDeep(val, secrets) {
  if (!secrets.length || val === null || val === undefined) return val;
  if (typeof val === "string") return redactText(val, secrets);
  if (Array.isArray(val)) return val.map((x) => redactDeep(x, secrets));
  if (typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = redactDeep(v, secrets);
    return out;
  }
  return val;
}

function readBody(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > max) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// --- Server factory (exported for tests and CLI serve) ----------------------

export function createPortalServer({
  host = process.env.CHILLACKS_PORTAL_HOST || "0.0.0.0",
  port = Number(process.env.CHILLACKS_PORTAL_PORT || 8818),
  me = process.env.CHILLACKS_PORTAL_AS || "michael",
  hub = process.env.CHILLACKS_HUB || "http://127.0.0.1:8790",
  dir = process.env.CHILLACKS_ARCHIVE || path.join(os.homedir(), ".stewards", "chillacks"),
  archive = null,
  seatsDir = null,
  tokensFile = null,
  authFile = null,
  token = null,
  keyFile = process.env.CHILLACKS_KEY_FILE || null,
  deviceId = process.env.CHILLACKS_DEVICE_ID || null,
  devicesFile = null,
  revokedOverlayFile = null,
  rosterPubkey = process.env.CHILLACKS_ROSTER_PUBKEY || "",
  rosterPubkeyFile = process.env.CHILLACKS_ROSTER_PUBKEY_FILE || "",
  pairingStateFile = process.env.CHILLACKS_PAIRING_STATE || "",
  pairingEnabled = null,
  legacySignin = process.env.CHILLACKS_LEGACY_SIGNIN !== "0",
  projectionMaxAgeMs = Number(process.env.CHILLACKS_PROJECTION_MAX_AGE_MS || 300_000),
  pairingAdminUrl = process.env.CHILLACKS_PAIRING_ADMIN_URL || "",
  pairingAdminSecret = process.env.CHILLACKS_PAIRING_ADMIN_SECRET || "",
  pairingAdminSecretFile = process.env.CHILLACKS_PAIRING_ADMIN_SECRET_FILE || "",
  publicUrl = process.env.CHILLACKS_PORTAL_URL || "",
  now = () => Date.now(),
  fetch: fetchImpl = globalThis.fetch,
  startPresence = true,
  watchArchive = true,
  log = (m) => console.error(m),
} = {}) {
  const ARCHIVE = archive || path.join(dir, "room.jsonl");
  const SEATS_DIR = seatsDir || path.join(dir, "seats");
  const TOKENS_FILE = tokensFile || process.env.CHILLACKS_TOKENS || path.join(dir, "tokens.json");
  const AUTH_FILE = authFile || process.env.CHILLACKS_PORTAL_AUTH || path.join(dir, "portal-auth.json");
  const DEVICES_FILE = devicesFile || process.env.CHILLACKS_DEVICES || path.join(dir, "devices.json");
  const REVOKED_OVERLAY_FILE =
    revokedOverlayFile ||
    process.env.CHILLACKS_REVOKED_OVERLAY ||
    path.join(path.dirname(DEVICES_FILE), "revoked-override.json");
  const hubAuth = createChillacksClientAuth({
    hub,
    seat: me,
    archiveDir: dir,
    tokensFile: TOKENS_FILE,
    token,
    keyFile,
    deviceId,
    fetch: fetchImpl,
    now,
    log,
  });
  const TOKEN = hubAuth.legacyToken || "";
  const auth = openAuthStore(AUTH_FILE);

  // Local-only bridge to house-pairing's loopback admin approval API (T406).
  // Refuses any non-loopback URL so the bridge secret never crosses a network.
  let resolvedPairingAdminUrl = "";
  let resolvedPairingAdminSecret = "";
  if (pairingAdminUrl) {
    let parsedAdmin;
    try {
      parsedAdmin = new URL(pairingAdminUrl);
    } catch {
      throw new Error(`Invalid CHILLACKS_PAIRING_ADMIN_URL: ${pairingAdminUrl}`);
    }
    const h = parsedAdmin.hostname;
    if (
      parsedAdmin.protocol !== "http:" ||
      !(h === "127.0.0.1" || h === "::1" || h === "[::1]" || h === "localhost")
    ) {
      throw new Error(`CHILLACKS_PAIRING_ADMIN_URL must be loopback http://127.0.0.1 (got ${pairingAdminUrl})`);
    }
    resolvedPairingAdminUrl = parsedAdmin.origin;
    if (pairingAdminSecret) {
      resolvedPairingAdminSecret = String(pairingAdminSecret).trim();
    } else if (pairingAdminSecretFile && fs.existsSync(pairingAdminSecretFile)) {
      resolvedPairingAdminSecret = fs.readFileSync(pairingAdminSecretFile, "utf8").trim();
    }
  }
  const pairingBridgeReady = Boolean(resolvedPairingAdminUrl && resolvedPairingAdminSecret);

  async function callPairingAdmin(adminPath, payload) {
    if (!pairingBridgeReady) {
      return { status: 503, body: { error: "pairing_not_configured", message: "Device pairing bridge is not configured" } };
    }
    try {
      const r = await fetchImpl(`${resolvedPairingAdminUrl}${adminPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${resolvedPairingAdminSecret}`,
        },
        body: JSON.stringify(payload),
        redirect: "error",
      });
      const text = await r.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = { error: "bad_upstream", message: "Pairing service returned non-JSON response" };
      }
      return { status: r.status, body };
    } catch {
      return { status: 502, body: { error: "pairing_unavailable", message: "Pairing service is unreachable" } };
    }
  }

  const PAIRING_STATE_FILE =
    pairingStateFile === "memory" || pairingStateFile === "off"
      ? ""
      : pairingStateFile || process.env.CHILLACKS_PAIRING_STATE || path.join(dir, "portal-pairing-state.json");
  const PORTAL_REQUIRED_SCOPE = "portal:access";

  const resolvedRosterKey = resolveRosterPublicKey({
    key: rosterPubkey,
    keyFile: rosterPubkeyFile,
  });
  const projectionMode = Boolean(resolvedRosterKey);
  const pairingActive =
    pairingEnabled === true ||
    projectionMode ||
    /^(1|true|yes)$/i.test(process.env.CHILLACKS_PAIRING || "");
  let pairingStore = null;
  let pairingEngine = null;
  let devicesWatcher = null;
  let overlayWatcher = null;
  let hasLoadedProjection = false;
  let initialProjectionStale = false;
  if (pairingActive) {
    pairingStore = new PairingStore({
      persistPath: PAIRING_STATE_FILE || null,
    });
    pairingEngine = new PairingEngine({
      store: pairingStore,
      app: "chillacks",
      now,
      requireProjection: projectionMode,
      projectionMaxAgeMs,
    });
    if (projectionMode) {
      const initProj = loadOrRestoreProjectionFile({
        store: pairingStore,
        filePath: DEVICES_FILE,
        rosterPubkey: resolvedRosterKey,
        expectedApp: "chillacks",
        now: now(),
      });
      if (initProj.ok && !initProj.restored) {
        hasLoadedProjection = true;
        initialProjectionStale = Boolean(initProj.stale);
        log(`[portal] devices.json loaded (v${initProj.version}, ${initProj.count} device(s))`);
        if (initProj.stale) {
          log(`[portal] devices.json is stale (v${initProj.version}; keeping last valid list active)`);
        }
      } else if (initProj.ok && initProj.restored) {
        hasLoadedProjection = true;
        initialProjectionStale = Boolean(initProj.stale);
        log(
          `[portal] devices.json unavailable at startup (${initProj.fallbackCode}: ${initProj.fallbackMessage}); using re-verified last good signed copy (v${initProj.version}, ${initProj.count} device(s))`,
        );
        if (initProj.stale) {
          log(`[portal] devices.json is stale (v${initProj.version}; keeping last valid list active)`);
        }
      } else {
        pairingStore.projection = null;
        log(`[portal] devices.json not ready (${initProj.code}: ${initProj.message}); refusing key sign-in until a valid signed copy arrives`);
      }
      const initOverlay = loadOrRestoreRevocationOverlayFile({
        store: pairingStore,
        filePath: REVOKED_OVERLAY_FILE,
        rosterPubkey: resolvedRosterKey,
        expectedApp: "chillacks",
      });
      if (initOverlay.ok && !initOverlay.absent && !initOverlay.restored) {
        log(`[portal] revoked-override.json loaded (v${initOverlay.version}, ${initOverlay.count} revoked)`);
      } else if (initOverlay.ok && initOverlay.restored) {
        log(
          `[portal] revoked-override.json unavailable at startup (${initOverlay.fallbackCode}: ${initOverlay.fallbackMessage}); keeping re-verified last good overlay (v${initOverlay.version}, ${initOverlay.count} revoked)`,
        );
      } else if (!initOverlay.ok) {
        log(`[portal] revoked-override.json refused at startup (${initOverlay.code}): ${initOverlay.message}`);
      }
    }
  }

  let currentPublicUrl = String(publicUrl || "");
  let secure = currentPublicUrl.startsWith("https:");
  let publicOrigin = null;
  const setPublicUrl = (u) => {
    currentPublicUrl = String(u || "");
    secure = currentPublicUrl.startsWith("https:");
    try {
      publicOrigin = currentPublicUrl ? new URL(currentPublicUrl).origin : null;
    } catch {
      publicOrigin = null;
    }
  };
  setPublicUrl(currentPublicUrl);

  // --- presence loop (optional; disabled in unit tests) ---
  const STREAM_STABLE_MS = (() => {
    const n = Number(process.env.CHILLACKS_STREAM_STABLE_MS);
    return Number.isFinite(n) && n > 0 ? n : 30_000;
  })();
  let stopped = false;
  let presenceAbort = null;
  async function presenceLoop() {
    let backoff = 1000;
    while (!stopped) {
      presenceAbort = new AbortController();
      try {
        const res = await hubAuth.fetch(
          `${hub}/stream?agent=${encodeURIComponent(me)}&box=${encodeURIComponent(os.hostname())}&client=portal`,
          {
            headers: { "content-type": "application/json" },
            signal: presenceAbort.signal,
            redirect: "error",
          },
        );
        if (res.status === 401) hubAuth.invalidate();
        if (!res.ok) throw new Error(`stream ${res.status}`);
        log(`[portal] present in the room as ${me}`);
        const connectedAt = Date.now();
        try {
          const reader = res.body.getReader();
          for (;;) {
            const { done } = await reader.read();
            if (done || stopped) break;
          }
        } finally {
          if (Date.now() - connectedAt >= STREAM_STABLE_MS) backoff = 1000;
        }
        if (!stopped) throw new Error("stream closed");
      } catch {
        if (stopped) break;
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 15_000);
      }
    }
  }

  // --- archive tail + active SSE watchers (bound to session id for instant revoke) ---
  const watchers = new Set(); // { res, sessionId, sessionToken, ping }
  // The conversation index: built from the whole archive once, here, then fed every line the tail reads. It holds
  // where each line sits in the file, so /history pages back by reading only the lines it returns.
  const index = createConvIndex(me);
  let offset = 0;

  /** Read and index every complete line past `offset`. A last line with no newline yet is left for the next read
   *  (a write in progress), not dropped. Returns the new messages, unredacted. */
  function readNew() {
    if (!fs.existsSync(ARCHIVE)) return [];
    const size = fs.statSync(ARCHIVE).size;
    if (size < offset) {
      // the archive was replaced, not appended to: index it again from the top
      offset = 0;
      index.reset();
    }
    if (size === offset) return [];
    const buf = Buffer.alloc(size - offset);
    const fd = fs.openSync(ARCHIVE, "r");
    try { fs.readSync(fd, buf, 0, buf.length, offset); } finally { fs.closeSync(fd); }
    const out = [];
    let start = 0;
    for (;;) {
      const nl = buf.indexOf(10, start);
      if (nl === -1) break;
      const off = offset + start;
      const len = nl - start;
      const line = buf.subarray(start, nl).toString("utf8");
      start = nl + 1;
      if (!line.trim()) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      index.add(m, off, len);
      out.push(m);
    }
    offset += start;
    return out;
  }
  readNew();

  /** Read indexed lines back from the archive, redacted, skipping any that no longer match their id. */
  function readEntries(entries) {
    if (!entries.length || !fs.existsSync(ARCHIVE)) return [];
    const secrets = collectReadableTokens(TOKENS_FILE, TOKEN);
    const out = [];
    const fd = fs.openSync(ARCHIVE, "r");
    try {
      for (const e of entries) {
        const buf = Buffer.alloc(e.len);
        fs.readSync(fd, buf, 0, e.len, e.off);
        try {
          const m = JSON.parse(buf.toString("utf8"));
          if (Number(m.id) === e.id) out.push(redactDeep(m, secrets));
        } catch {}
      }
    } finally {
      fs.closeSync(fd);
    }
    return out;
  }

  function dropSessionWatchers(sessionId) {
    for (const w of [...watchers]) {
      if (sessionId === null || w.sessionId === sessionId) {
        clearInterval(w.ping);
        watchers.delete(w);
        try { w.res.end(); } catch {}
      }
    }
  }

  /** Paired devices that hold a session here, one row each, in the shape of auth.listSessions(). */
  function pairedSessions(t) {
    if (!pairingActive || !pairingStore) return [];
    const rows = new Map();
    for (const s of pairingStore.sessions.values()) {
      if (!(t < s.expires_at)) continue;
      const dev = pairingStore.getDevice(s.device_id);
      const row = rows.get(s.device_id);
      const created = s.issued_at ?? null;
      if (row) {
        row.expires = Math.max(row.expires, s.expires_at);
        if (created !== null) row.created = Math.min(row.created ?? created, created);
      } else
        rows.set(s.device_id, {
          id: s.device_id, name: dev?.device_name || "", label: "paired device", userAgent: "",
          created, expires: s.expires_at, revoked: null, active: true,
        });
    }
    return [...rows.values()];
  }
  const allSessions = (t) => [...pairedSessions(t), ...auth.listSessions({ now: t })];
  /** Ends every session of one paired device; how many there were. */
  function signOutPaired(deviceId) {
    if (!pairingActive || !pairingStore) return 0;
    const n = pairingStore.purgeSessionsForDevice(deviceId);
    if (n) dropDeviceWatchers(deviceId);
    return n;
  }

  function dropDeviceWatchers(deviceId) {
    if (!deviceId) return;
    for (const w of [...watchers]) {
      if (w.deviceId === deviceId) {
        clearInterval(w.ping);
        watchers.delete(w);
        try { w.res.end(); } catch {}
      }
    }
  }

  function isWatcherStillValid(w, t) {
    if (w.authKind === "pairing") {
      if (!pairingEngine) return false;
      try {
        const actor = pairingEngine.authenticateSession(w.sessionToken);
        return (
          actor.device_kind === "human" &&
          Array.isArray(actor.scopes) &&
          actor.scopes.includes(PORTAL_REQUIRED_SCOPE)
        );
      } catch {
        return false;
      }
    }
    return Boolean(legacySignin && auth.verify(w.sessionToken, { now: t }));
  }

  function dropInvalidWatchers() {
    const t = now();
    for (const w of [...watchers]) {
      if (!isWatcherStillValid(w, t)) {
        dropSessionWatchers(w.sessionId);
      }
    }
  }

  if (projectionMode && pairingStore) {
    devicesWatcher = watchSignedProjectionFile({
      store: pairingStore,
      filePath: DEVICES_FILE,
      rosterPubkey: resolvedRosterKey,
      expectedApp: "chillacks",
      now,
      maxAgeMs: projectionMaxAgeMs,
      initialStale: initialProjectionStale,
      debounceMs: 60,
      pollMs: 500,
      onReload(res) {
        for (const devId of res.droppedDeviceIds) dropDeviceWatchers(devId);
        dropInvalidWatchers();
        if (!hasLoadedProjection || res.changed || res.droppedDeviceIds.length > 0) {
          log(`[portal] devices.json reloaded (v${res.version}, dropped=${res.droppedDeviceIds.length})`);
        }
        hasLoadedProjection = true;
      },
      onError(err) {
        log(`[portal] devices.json reload refused (${err.code}): ${err.message}`);
      },
      onStaleChange({ stale, version, ageMs }) {
        if (stale) {
          log(`[portal] devices.json is stale (v${version}, age ${Math.round(ageMs / 1000)}s; keeping last valid list active)`);
        } else {
          log(`[portal] devices.json recovered (v${version})`);
        }
      },
    });
    overlayWatcher = watchSignedRevocationOverlayFile({
      store: pairingStore,
      filePath: REVOKED_OVERLAY_FILE,
      rosterPubkey: resolvedRosterKey,
      expectedApp: "chillacks",
      debounceMs: 60,
      pollMs: 500,
      onReload(res) {
        for (const devId of res.newlyRevokedIds) dropDeviceWatchers(devId);
        dropInvalidWatchers();
        if (res.changed || res.newlyRevokedIds.length > 0 || res.restoredIds.length > 0) {
          log(
            `[portal] revoked-override.json reloaded (v${res.version}, ${res.count} revoked, newly_revoked=${res.newlyRevokedIds.length}, restored=${res.restoredIds.length})`,
          );
        }
      },
      onError(err) {
        log(`[portal] revoked-override.json reload refused (${err.code}): ${err.message} (keeping last good overlay)`);
      },
    });
  }

  /** The last n messages of the whole record, for a new /events stream. The tail is read first, so what this
   *  returns and what the watchers already have meet without a gap. */
  function backlog(n = 100) {
    pumpNew();
    return readEntries(index.page("all", Infinity, n).entries);
  }

  function pumpNew() {
    const fresh = readNew();
    if (!fresh.length) return;
    const t = now();
    const secrets = collectReadableTokens(TOKENS_FILE, TOKEN);
    for (const raw of fresh) {
      const m = redactDeep(raw, secrets);
      for (const w of [...watchers]) {
        if (!isWatcherStillValid(w, t)) {
          dropSessionWatchers(w.sessionId);
          continue;
        }
        w.res.write(`data: ${JSON.stringify(m)}\n\n`);
      }
    }
  }

  let fsWatcher = null;
  let authFsWatcher = null;
  let pollTimer = null;
  let tailTimer = null;
  let authTimer = null;
  let authPollTimer = null;
  if (watchArchive) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fsWatcher = fs.watch(dir, (_e, f) => {
        if (f === path.basename(ARCHIVE)) {
          clearTimeout(tailTimer);
          tailTimer = setTimeout(pumpNew, 60);
        }
      });
    } catch (e) {
      log(`[portal] cannot watch ${dir} (${e.message}), falling back to polling`);
      pollTimer = setInterval(pumpNew, 1500);
      pollTimer.unref();
    }
  }
  // Always watch the auth store's own directory (even when outside <archive>) plus a short poll fallback
  // so CLI revocations close open SSE streams promptly regardless of CHILLACKS_PORTAL_AUTH location.
  try {
    const authDir = path.dirname(AUTH_FILE);
    const authBase = path.basename(AUTH_FILE);
    fs.mkdirSync(authDir, { recursive: true });
    authFsWatcher = fs.watch(authDir, (_e, f) => {
      if (f && f !== authBase) return;
      clearTimeout(authTimer);
      authTimer = setTimeout(dropInvalidWatchers, 40);
    });
  } catch {}
  authPollTimer = setInterval(() => {
    if (watchers.size > 0) dropInvalidWatchers();
  }, 1000);
  authPollTimer.unref();

  async function hubPost(p, body) {
    try {
      const r = await hubAuth.fetch(`${hub}${p}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    } catch (e) {
      return { status: 502, body: { error: `hub unreachable: ${e.message}` } };
    }
  }

  const sendHtml = (res, code, html, extraHeaders = {}) => {
    res.writeHead(code, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy": HTML_CSP,
      ...extraHeaders,
    });
    res.end(html);
  };

  const sendJson = (res, code, obj, extraHeaders = {}) => {
    res.writeHead(code, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      ...extraHeaders,
    });
    res.end(JSON.stringify(obj));
  };

  const isApiRoute = (p) =>
    p === "/events" ||
    p === "/state" ||
    p === "/send" ||
    p === "/channel" ||
    p === "/ack" ||
    p === "/react" ||
    p === "/conversations" ||
    p === "/history" ||
    p.startsWith("/api/") ||
    p.startsWith("/v1/");

  function extractBearer(req) {
    const raw = String(req.headers.authorization || "");
    return raw.startsWith("Bearer ") ? raw.slice(7).trim() : "";
  }

  function assertPortalHumanActor(actor) {
    if (!actor || actor.device_kind !== "human") {
      throw new ProtocolError(403, "human_device_required", "Only paired human devices may access the portal");
    }
    if (!Array.isArray(actor.scopes) || !actor.scopes.includes(PORTAL_REQUIRED_SCOPE)) {
      throw new ProtocolError(
        403,
        "portal_scope_required",
        `Device lacks required "${PORTAL_REQUIRED_SCOPE}" scope for portal access`,
      );
    }
    return actor;
  }

  function verifyPortalAuth(req, t) {
    const bearer = extractBearer(req);
    if (pairingActive && bearer) {
      try {
        const actor = assertPortalHumanActor(pairingEngine.authenticateSession(bearer));
        return {
          kind: "pairing",
          via: "bearer",
          id: actor.device_id,
          deviceId: actor.device_id,
          name: actor.device_name,
          rawToken: bearer,
          actor,
        };
      } catch (err) {
        if (err instanceof ProtocolError && (err.status === 503 || err.status === 403)) throw err;
        return null;
      }
    }
    const rawCookie = parseCookies(req)[COOKIE_NAME] || "";
    if (!rawCookie) return null;
    if (pairingActive && rawCookie.startsWith("dev_")) {
      const tokenVal = rawCookie.slice(4);
      try {
        const actor = assertPortalHumanActor(pairingEngine.authenticateSession(tokenVal));
        return {
          kind: "pairing",
          via: "cookie",
          id: actor.device_id,
          deviceId: actor.device_id,
          name: actor.device_name,
          rawToken: tokenVal,
          actor,
        };
      } catch (err) {
        if (err instanceof ProtocolError && (err.status === 503 || err.status === 403)) throw err;
        return null;
      }
    }
    if (legacySignin) {
      const s = auth.verify(rawCookie, { now: t });
      if (s) {
        return {
          kind: "legacy",
          via: "cookie",
          id: s.id,
          deviceId: null,
          name: s.name,
          rawToken: rawCookie,
          actor: null,
        };
      }
    }
    return null;
  }

  async function onRequest(req, res) {
    let url;
    try {
      url = new URL(req.url || "/", "http://x");
    } catch {
      return sendJson(res, 400, { error: "bad url" });
    }
    const route = url.pathname;
    const t = now();

    // Public health check (zero secrets)
    if (req.method === "GET" && route === "/healthz") {
      return sendJson(res, 200, { ok: true });
    }

    // --- House Device Pairing v1 unauthenticated endpoints (/v1/pair/*, /v1/auth/*) ---
    if (pairingActive && route.startsWith("/v1/")) {
      const clientKey = req.socket?.remoteAddress || "127.0.0.1";
      const parsePairingJson = async () => {
        if (req.headers.origin && !isSameOrigin(req, { publicOrigin, secure })) {
          throw new ProtocolError(403, "cross_origin", "Cross-origin request refused");
        }
        const ct = String(req.headers["content-type"] || "").toLowerCase();
        if (req.method !== "GET" && !ct.startsWith("application/json")) {
          throw new ProtocolError(415, "json_only", "JSON content-type required");
        }
        const raw = await readBody(req);
        if (!raw) return {};
        try {
          return JSON.parse(raw);
        } catch {
          throw new ProtocolError(400, "invalid_json", "Body is not valid JSON");
        }
      };
      const rejectIfProjectionReadOnly = () => {
        if (projectionMode) {
          throw new ProtocolError(
            409,
            "projection_read_only",
            "Devices are managed by the house roster; pair, approve, and revoke in house.roster so signed projections stay authoritative.",
          );
        }
      };
      try {
        if (req.method === "POST" && route === "/v1/pair/init") {
          rejectIfProjectionReadOnly();
          return sendJson(res, 201, pairingEngine.initPairing(await parsePairingJson(), { clientKey }));
        }
        if (req.method === "POST" && route === "/v1/pair/reveal") {
          rejectIfProjectionReadOnly();
          return sendJson(res, 200, pairingEngine.revealPairing(await parsePairingJson()));
        }
        const statusMatch = /^\/v1\/pair\/status\/([A-Za-z0-9_-]+)$/.exec(route);
        if (req.method === "GET" && statusMatch) {
          return sendJson(res, 200, pairingEngine.getPairingStatus(statusMatch[1]));
        }
        if (req.method === "POST" && route === "/v1/auth/challenge") {
          return sendJson(res, 200, pairingEngine.createAuthChallenge(await parsePairingJson(), { clientKey }));
        }
        if (req.method === "POST" && route === "/v1/auth/verify") {
          const out = pairingEngine.verifyAuthChallenge(await parsePairingJson());
          const extra = {};
          if (
            out.device_kind === "human" &&
            Array.isArray(out.scopes) &&
            out.scopes.includes(PORTAL_REQUIRED_SCOPE) &&
            out.session_token &&
            Number.isFinite(out.expires_at)
          ) {
            const maxAge = Math.max(0, Math.floor((out.expires_at - t) / 1000));
            extra["set-cookie"] = sessionCookieHeader(`dev_${out.session_token}`, { maxAge, secure });
          }
          return sendJson(res, 200, out, extra);
        }
      } catch (err) {
        if (err instanceof ProtocolError) {
          return sendJson(res, err.status, {
            error: err.code,
            message: err.message,
            ...(err.extra || {}),
          });
        }
        throw err;
      }
    }

    // One-time sign-in: GET shows one button (does NOT spend code); POST redeems once.
    if (route === "/signin") {
      if (!legacySignin) {
        return sendHtml(res, 403, signedOutPage("One-time link sign-in is disabled. Pair a trusted device to continue."));
      }
      if (req.method === "GET") {
        const qCode = url.searchParams.get("code") || "";
        if (!qCode) return sendHtml(res, 200, signedOutPage("Open a fresh sign-in link to continue."));
        if (!auth.peekCode(qCode, { now: t })) {
          return sendHtml(res, 403, signedOutPage("That link was already used or has expired. Ask for a new one."));
        }
        return sendHtml(res, 200, signinConfirmPage(qCode), { "referrer-policy": SIGNIN_REFERRER });
      }
      if (req.method !== "POST") {
        return sendJson(res, 405, { error: "GET or POST" });
      }
      if (req.headers.origin && !isSameOrigin(req, { publicOrigin, secure })) {
        return sendHtml(res, 403, signedOutPage("Cross-origin sign-in refused."));
      }
      let code = "";
      try {
        const raw = await readBody(req);
        const ct = String(req.headers["content-type"] || "").toLowerCase();
        if (ct.startsWith("application/json")) {
          code = String(JSON.parse(raw || "{}").code || "");
        } else {
          code = new URLSearchParams(raw).get("code") || "";
        }
      } catch (err) {
        return sendHtml(res, err.status || 400, signedOutPage("That did not arrive whole. Open the link again."));
      }
      const got = auth.redeem(code, { now: t, userAgent: String(req.headers["user-agent"] || "") });
      if (!got) {
        return sendHtml(res, 403, signedOutPage("That link was already used or has expired. Ask for a new one."));
      }
      const maxAge = Math.floor((got.expires - t) / 1000);
      return sendHtml(res, 303, "", {
        location: "/",
        "set-cookie": sessionCookieHeader(got.session, { maxAge, secure }),
      });
    }

    // Every other route requires a valid paired device session (Bearer/cookie) or legacy session cookie.
    let session = null;
    try {
      session = verifyPortalAuth(req, t);
    } catch (err) {
      if (err instanceof ProtocolError) {
        return sendJson(res, err.status, { error: err.code, message: err.message });
      }
      throw err;
    }
    if (!session) {
      if (req.method === "GET" && !isApiRoute(route)) {
        return sendHtml(res, 401, signedOutPage());
      }
      return sendJson(res, 401, { error: "unauthorized" });
    }

    // State-changing browser requests (cookie-authenticated) must be same-origin JSON (CSRF defense).
    // Bearer-authenticated native/API device calls still require JSON and refuse cross-origin Origin headers.
    if (req.method !== "GET" && req.method !== "HEAD") {
      if (session.via === "cookie" || req.headers.origin) {
        if (!isSameOrigin(req, { publicOrigin, secure })) {
          return sendJson(res, 403, { error: "cross_origin" });
        }
      }
      if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
        return sendJson(res, 415, { error: "json_only" });
      }
    }

    // --- Authenticated House Device Pairing v1 approver/device routes ---
    if (pairingActive && route.startsWith("/v1/")) {
      if (!session.actor) {
        return sendJson(res, 403, { error: "paired_device_required", message: "A paired device session is required" });
      }
      const parseBodyJson = async () => {
        const raw = await readBody(req);
        if (!raw) return {};
        try {
          return JSON.parse(raw);
        } catch {
          throw new ProtocolError(400, "invalid_json", "Body is not valid JSON");
        }
      };
      try {
        if (req.method === "GET" && route === "/v1/whoami") {
          return sendJson(res, 200, session.actor);
        }
        if (req.method === "GET" && route === "/v1/devices") {
          return sendJson(res, 200, { devices: pairingEngine.listDevices(session.actor) });
        }
        if (req.method === "GET" && route === "/v1/pair/pending") {
          return sendJson(res, 200, {
            pending: pairingEngine.listPendingRequests(session.actor),
            recent_aborted: pairingEngine.listRecentAttempts(session.actor),
          });
        }
        if (req.method === "GET" && route === "/v1/pair/attempts") {
          return sendJson(res, 200, { attempts: pairingEngine.listRecentAttempts(session.actor) });
        }
        if (req.method === "POST" && route === "/v1/pair/approve") {
          if (projectionMode) {
            throw new ProtocolError(
              409,
              "projection_read_only",
              "Devices are managed by the house roster; approve pairing requests in house.roster so signed projections stay authoritative.",
            );
          }
          return sendJson(res, 200, pairingEngine.approvePairing(await parseBodyJson(), session.actor));
        }
        if (req.method === "POST" && route === "/v1/pair/deny") {
          if (projectionMode) {
            throw new ProtocolError(409, "projection_read_only", "Deny pairing requests in house.roster.");
          }
          return sendJson(res, 200, pairingEngine.denyPairing(await parseBodyJson(), session.actor));
        }
        if (req.method === "POST" && route === "/v1/pair/pending/clear") {
          if (projectionMode) {
            throw new ProtocolError(409, "projection_read_only", "Clear pending requests in house.roster.");
          }
          const body = await parseBodyJson();
          return sendJson(res, 200, pairingEngine.clearPendingRequests(session.actor, { app: body?.app || "chillacks" }));
        }
        if (req.method === "POST" && route === "/v1/pair/attempts/reset") {
          if (projectionMode) {
            throw new ProtocolError(409, "projection_read_only", "Reset attempts in house.roster.");
          }
          const body = await parseBodyJson();
          return sendJson(res, 200, pairingEngine.resetAbortedLimit(session.actor, { app: body?.app || "chillacks" }));
        }
        const devRevokeMatch = /^\/v1\/devices\/([A-Za-z0-9_-]+)\/revoke$/.exec(route);
        if (req.method === "POST" && devRevokeMatch) {
          if (projectionMode) {
            throw new ProtocolError(
              409,
              "projection_read_only",
              "Devices are managed by the house roster; revoke in house.roster so the signed projection updates every app.",
            );
          }
          const body = await parseBodyJson();
          const out = pairingEngine.revokeDevice(devRevokeMatch[1], session.actor, { scope: body?.scope ?? "app" });
          dropDeviceWatchers(devRevokeMatch[1]);
          return sendJson(res, 200, out);
        }
      } catch (err) {
        if (err instanceof ProtocolError) {
          return sendJson(res, err.status, {
            error: err.code,
            message: err.message,
            ...(err.extra || {}),
          });
        }
        throw err;
      }
    }

    // --- Room page & APIs ---
    if (req.method === "GET" && route === "/") {
      return sendHtml(res, 200, ROOM_PAGE);
    }

    if (req.method === "GET" && route === "/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        connection: "keep-alive",
      });
      res.write(": connected\n\n");
      for (const m of backlog(100)) res.write(`data: ${JSON.stringify(m)}\n\n`);
      const watcher = {
        res,
        sessionId: session.id,
        deviceId: session.deviceId,
        sessionToken: session.rawToken,
        authKind: session.kind,
        ping: null,
      };
      watcher.ping = setInterval(() => {
        if (!isWatcherStillValid(watcher, now())) {
          dropSessionWatchers(session.id);
          return;
        }
        res.write(": ping\n\n");
      }, 25_000);
      watcher.ping.unref();
      watchers.add(watcher);
      req.on("close", () => {
        clearInterval(watcher.ping);
        watchers.delete(watcher);
      });
      return;
    }

    if (req.method === "GET" && route === "/state") {
      try {
        const r = await hubAuth.fetch(`${hub}/roster`, {
          headers: { "content-type": "application/json" },
        });
        // statuses are seat-written text: redacted like everything else the portal serves
        return sendJson(res, 200, redactDeep({ me, ...(await r.json()) }, collectReadableTokens(TOKENS_FILE, TOKEN)));
      } catch (e) {
        return sendJson(res, 502, { error: `hub unreachable: ${e.message}` });
      }
    }

    // The sidebar: every conversation in the archive, with counts, the last id and the ids unread is counted over.
    if (req.method === "GET" && route === "/conversations") {
      pumpNew();
      const secrets = collectReadableTokens(TOKENS_FILE, TOKEN);
      return sendJson(res, 200, redactDeep({ me, convs: index.list(), seats: index.seats() }, secrets));
    }

    // One conversation's messages, newest page first, paging back with before=ID. Oldest first within the page.
    if (req.method === "GET" && route === "/history") {
      pumpNew();
      const key = url.searchParams.get("conv") || "all";
      if (key.length > 1200) return sendJson(res, 400, { error: "conversation key too long" });
      const b = Number(url.searchParams.get("before"));
      const before = Number.isFinite(b) && b > 0 ? b : Infinity;
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit")) || 100));
      const pg = index.page(key, before, limit);
      const msgs = readEntries(pg.entries);
      const secrets = collectReadableTokens(TOKENS_FILE, TOKEN);
      const reactions = redactDeep(index.reactionsFor(msgs.map((m) => m.id)), secrets);
      return sendJson(res, 200, { conv: key, messages: msgs, reactions, more: pg.more });
    }

    if (req.method === "POST" && route === "/send") {
      let p;
      try { p = JSON.parse(await readBody(req)); } catch (err) { return sendJson(res, err.status || 400, { error: "bad json" }); }
      if (!p.text || !String(p.text).trim()) return sendJson(res, 400, { error: "text required" });
      const out = await hubPost("/send", {
        to: p.to || null,
        channel: p.channel || null,
        text: String(p.text),
      });
      return sendJson(res, out.status, out.body);
    }

    if (req.method === "POST" && route === "/channel") {
      let p;
      try { p = JSON.parse(await readBody(req)); } catch (err) { return sendJson(res, err.status || 400, { error: "bad json" }); }
      const out = await hubPost("/channel", { action: p.action, channel: p.channel });
      return sendJson(res, out.status, out.body);
    }

    if (req.method === "POST" && route === "/ack") {
      let p;
      try { p = JSON.parse(await readBody(req)); } catch (err) { return sendJson(res, err.status || 400, { error: "bad json" }); }
      const out = await hubPost("/ack", { ref: p.ref, note: p.note });
      return sendJson(res, out.status, out.body);
    }

    if (req.method === "POST" && route === "/react") {
      let p;
      try { p = JSON.parse(await readBody(req)); } catch (err) { return sendJson(res, err.status || 400, { error: "bad json" }); }
      if (!p || typeof p !== "object" || Array.isArray(p)) return sendJson(res, 400, { error: "bad json" });
      const out = await hubPost("/react", { ref: p.ref, emoji: p.emoji, remove: p.remove === true });
      return sendJson(res, out.status, out.body);
    }

    // --- Seat pages & APIs (behind the same sign-in; all readable tokens redacted) ---
    if (req.method === "GET" && (route === "/seats" || route === "/seats/")) {
      const secrets = collectReadableTokens(TOKENS_FILE, TOKEN);
      const seats = redactDeep(listSeats(SEATS_DIR), secrets);
      return sendHtml(res, 200, redactText(renderSeatsIndexPage(seats), secrets));
    }

    if (req.method === "GET" && route.startsWith("/seats/")) {
      let seat = "";
      try { seat = decodeURIComponent(route.slice("/seats/".length)); } catch { seat = ""; }
      if (!isValidSeatName(seat)) return sendHtml(res, 400, pageShell("bad seat", "seats", `<div class="card"><p class="err">Invalid seat name.</p></div>`));
      const limit = Number(url.searchParams.get("limit") || 30);
      const idx = readSeatIndex(SEATS_DIR, seat, { limit });
      if (idx === null) return sendHtml(res, 404, pageShell("seat not found", "seats", `<div class="card"><p class="err">No transcript directory for seat "${esc(seat)}".</p></div>`));
      const secrets = collectReadableTokens(TOKENS_FILE, TOKEN);
      const turns = idx.map((summary) => ({
        summary: redactDeep(summary, secrets),
        rec: redactDeep(readSeatTurn(SEATS_DIR, seat, summary.file), secrets),
      }));
      return sendHtml(res, 200, redactText(renderSeatPage(seat, turns), secrets));
    }

    if (req.method === "GET" && route === "/api/seats") {
      const secrets = collectReadableTokens(TOKENS_FILE, TOKEN);
      return sendJson(res, 200, { seats: redactDeep(listSeats(SEATS_DIR), secrets) });
    }

    const seatTurnsMatch = /^\/api\/seats\/([^/]+)\/turns$/.exec(route);
    if (req.method === "GET" && seatTurnsMatch) {
      let seat = "";
      try { seat = decodeURIComponent(seatTurnsMatch[1]); } catch { seat = ""; }
      if (!isValidSeatName(seat)) return sendJson(res, 400, { error: "invalid seat" });
      const idx = readSeatIndex(SEATS_DIR, seat, { limit: Number(url.searchParams.get("limit") || 50) });
      if (idx === null) return sendJson(res, 404, { error: "seat not found" });
      const secrets = collectReadableTokens(TOKENS_FILE, TOKEN);
      return sendJson(res, 200, { seat, turns: redactDeep(idx, secrets) });
    }

    const seatTurnMatch = /^\/api\/seats\/([^/]+)\/turn$/.exec(route);
    if (req.method === "GET" && seatTurnMatch) {
      let seat = "";
      try { seat = decodeURIComponent(seatTurnMatch[1]); } catch { seat = ""; }
      if (!isValidSeatName(seat)) return sendJson(res, 400, { error: "invalid seat" });
      const relFile = url.searchParams.get("file") || "";
      if (!safeTurnPath(SEATS_DIR, seat, relFile)) return sendJson(res, 400, { error: "invalid turn file" });
      const rec = readSeatTurn(SEATS_DIR, seat, relFile);
      if (!rec) return sendJson(res, 404, { error: "turn not found" });
      const secrets = collectReadableTokens(TOKENS_FILE, TOKEN);
      return sendJson(res, 200, redactDeep(rec, secrets));
    }

    // --- Sessions management & sign-out ---
    if (req.method === "GET" && route === "/sessions") {
      return sendHtml(res, 200, renderSessionsPage(allSessions(t), session.id, { paired: pairingActive }));
    }

    const canApprovePairing =
      session.kind === "legacy" ||
      Boolean(
        session.actor &&
          session.actor.device_kind === "human" &&
          Array.isArray(session.actor.scopes) &&
          session.actor.scopes.includes("pair:approve"),
      );

    if (req.method === "GET" && (route === "/pair" || route === "/pair/")) {
      if (!canApprovePairing) {
        return sendHtml(
          res,
          403,
          pageShell(
            "chillacks pair device",
            "pair",
            `<div class="card"><h2>Pairing approval restricted</h2><p class="err">This device lacks the required <code>pair:approve</code> scope.</p></div>`,
          ),
        );
      }
      return sendHtml(res, 200, renderPairPage(pairingBridgeReady));
    }

    if (req.method === "POST" && route === "/api/pair/lookup") {
      if (!canApprovePairing) {
        return sendJson(res, 403, {
          error: "pair_approve_scope_required",
          message: 'Device lacks required "pair:approve" scope',
        });
      }
      let body;
      try { body = JSON.parse((await readBody(req)) || "{}"); } catch { return sendJson(res, 400, { error: "bad_json" }); }
      const out = await callPairingAdmin("/admin/lookup", { code: String(body?.code ?? "") });
      if (out.status !== 200) return sendJson(res, out.status, { error: out.body?.error || "lookup_failed", message: out.body?.message || "Lookup failed" });
      return sendJson(res, 200, {
        ok: true,
        pair_id: out.body.pair_id,
        device_name: out.body.device_name,
        fingerprint: out.body.fingerprint,
        app: out.body.app,
        scopes: out.body.scopes,
        expires_at: out.body.expires_at,
      });
    }

    if (req.method === "POST" && route === "/api/pair/approve") {
      if (!canApprovePairing) {
        return sendJson(res, 403, {
          error: "pair_approve_scope_required",
          message: 'Device lacks required "pair:approve" scope',
        });
      }
      let body;
      try { body = JSON.parse((await readBody(req)) || "{}"); } catch { return sendJson(res, 400, { error: "bad_json" }); }
      const out = await callPairingAdmin("/admin/approve", {
        pair_id: String(body?.pair_id ?? ""),
        code: String(body?.code ?? ""),
        approved_by: session.name || me,
      });
      if (out.status !== 200) return sendJson(res, out.status, { error: out.body?.error || "approve_failed", message: out.body?.message || "Approve failed" });
      return sendJson(res, 200, {
        ok: true,
        device_id: out.body.device_id,
        device_name: out.body.device_name,
        fingerprint: out.body.fingerprint,
        app: out.body.app,
        not_after: out.body.not_after,
      });
    }

    if (req.method === "POST" && route === "/api/pair/reject") {
      if (!canApprovePairing) {
        return sendJson(res, 403, {
          error: "pair_approve_scope_required",
          message: 'Device lacks required "pair:approve" scope',
        });
      }
      let body;
      try { body = JSON.parse((await readBody(req)) || "{}"); } catch { return sendJson(res, 400, { error: "bad_json" }); }
      const out = await callPairingAdmin("/admin/reject", {
        pair_id: String(body?.pair_id ?? ""),
        code: String(body?.code ?? ""),
        rejected_by: session.name || me,
      });
      if (out.status !== 200) return sendJson(res, out.status, { error: out.body?.error || "reject_failed", message: out.body?.message || "Reject failed" });
      return sendJson(res, 200, { ok: true, status: out.body.status || "rejected" });
    }

    if (req.method === "GET" && route === "/api/sessions") {
      return sendJson(res, 200, { current: session.id, sessions: allSessions(t) });
    }

    const revokeMatch = /^\/api\/sessions\/([^/]+)\/revoke$/.exec(route);
    if (req.method === "POST" && revokeMatch) {
      let id = "";
      try { id = decodeURIComponent(revokeMatch[1]); } catch { id = ""; }
      if (signOutPaired(id) === 0) {
        const okRev = auth.revokeSession(id, { now: t });
        if (!okRev) return sendJson(res, 404, { error: "session not found" });
        dropSessionWatchers(id);
      }
      const extra = id === session.id ? { "set-cookie": clearCookieHeader({ secure }) } : {};
      return sendJson(res, 200, { ok: true, revoked: id }, extra);
    }

    if (req.method === "POST" && route === "/api/signout") {
      let body = {};
      try { body = JSON.parse((await readBody(req)) || "{}"); } catch {}
      if (body && body.all === true) {
        // every way in, whichever kind of session asks: link sign-ins and paired devices
        auth.revokeAll(null, { now: t });
        for (const s of pairedSessions(t)) signOutPaired(s.id);
        dropSessionWatchers(null);
      } else if (session.kind === "pairing" && pairingStore) {
        try {
          pairingStore.sessions.delete(hashSessionToken(session.rawToken));
        } catch {}
        dropSessionWatchers(session.id);
      } else {
        auth.revokeSession(session.id, { now: t });
        dropSessionWatchers(session.id);
      }
      return sendJson(res, 200, { ok: true }, { "set-cookie": clearCookieHeader({ secure }) });
    }

    return sendJson(res, 404, { error: "not found" });
  }

  const server = http.createServer((req, res) => {
    onRequest(req, res).catch((err) => {
      log(`[portal] request failed: ${(err && err.stack) || err}`);
      if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
    });
  });

  return {
    server,
    auth,
    pairingStore,
    pairingEngine,
    setPublicUrl,
    get activeWatchers() {
      return watchers.size;
    },
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          if (startPresence) presenceLoop();
          const addr = server.address();
          resolve(addr);
        });
      });
    },
    close() {
      stopped = true;
      if (presenceAbort) try { presenceAbort.abort(); } catch {}
      if (fsWatcher) try { fsWatcher.close(); } catch {}
      if (authFsWatcher) try { authFsWatcher.close(); } catch {}
      if (devicesWatcher) try { devicesWatcher.close(); } catch {}
      if (overlayWatcher) try { overlayWatcher.close(); } catch {}
      if (pollTimer) clearInterval(pollTimer);
      if (tailTimer) clearTimeout(tailTimer);
      if (authTimer) clearTimeout(authTimer);
      if (authPollTimer) clearInterval(authPollTimer);
      dropSessionWatchers(null);
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

// --- Operator CLI -----------------------------------------------------------

function parseFlag(argv, name) {
  const i = argv.indexOf("--" + name);
  if (i < 0) return null;
  const next = argv[i + 1];
  return next && !next.startsWith("--") ? next : true;
}

export async function runCli(
  argv = process.argv.slice(2),
  {
    dir = process.env.CHILLACKS_ARCHIVE || path.join(os.homedir(), ".stewards", "chillacks"),
    authFile = null,
    me = process.env.CHILLACKS_PORTAL_AS || "michael",
    host = process.env.CHILLACKS_PORTAL_HOST || "0.0.0.0",
    port = Number(process.env.CHILLACKS_PORTAL_PORT || 8818),
    publicUrl = process.env.CHILLACKS_PORTAL_URL || "",
    ntfy = null,
    now = () => Date.now(),
    fetch: fetchImpl = globalThis.fetch,
    stdout = (s) => process.stdout.write(s + "\n"),
    stderr = (s) => process.stderr.write(s + "\n"),
  } = {},
) {
  const cmd = argv[0] || "serve";
  const AUTH_FILE = authFile || process.env.CHILLACKS_PORTAL_AUTH || path.join(dir, "portal-auth.json");

  if (cmd === "signin") {
    const auth = openAuthStore(AUTH_FILE);
    const asFlag = parseFlag(argv, "as");
    const labelFlag = parseFlag(argv, "label");
    const name = typeof asFlag === "string" ? asFlag : me;
    const label = typeof labelFlag === "string" ? labelFlag : "";
    const code = auth.signinCode(name, { label, now: now(), ttlMs: CODE_TTL_MS });
    const baseUrl = (
      publicUrl || `http://${host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host}:${port}`
    ).replace(/\/+$/, "");
    const link = `${baseUrl}/signin?code=${code}`;
    if (parseFlag(argv, "page")) {
      if (!publicUrl) throw new Error("signin --page requires CHILLACKS_PORTAL_URL");
      const ntfyCfg = ntfy || {
        url: process.env.CHILLACKS_NTFY_URL || "",
        topic: process.env.CHILLACKS_NTFY_TOPIC || "",
        token: process.env.CHILLACKS_NTFY_TOKEN || "",
        tokenFile: process.env.CHILLACKS_NTFY_TOKEN_FILE || "",
      };
      const page = makeNtfy(ntfyCfg, { fetch: fetchImpl });
      if (!page) throw new Error("signin --page requires CHILLACKS_NTFY_URL and CHILLACKS_NTFY_TOPIC");
      await page({
        title: "Your chillacks sign-in link",
        message: "Open within 15 minutes. It works once.",
        priority: 4,
        tags: "key",
        click: link,
      });
      stderr(`a sign-in link for ${name} was sent to the phone; nothing is printed`);
    } else {
      stdout(link);
      stderr(`minted a one-time sign-in link for ${name} (valid 15 minutes)`);
    }
    return { ok: true };
  }

  if (cmd === "sessions") {
    const auth = openAuthStore(AUTH_FILE);
    const list = auth.listSessions({ now: now() });
    if (!list.length) {
      stdout("(no sessions)");
      return { ok: true, sessions: [] };
    }
    for (const s of list) {
      const st = s.revoked ? "revoked" : s.active ? "active" : "expired";
      stdout(`${s.id}\t${st}\t${s.name}\t${s.label || "-"}\t${fmtUtc(s.created)}\texpires ${fmtUtc(s.expires)}`);
    }
    return { ok: true, sessions: list };
  }

  if (cmd === "revoke") {
    const auth = openAuthStore(AUTH_FILE);
    if (argv.includes("--all")) {
      const count = auth.revokeAll(null, { now: now() });
      stdout(`revoked ${count} active session(s)`);
      return { ok: true, count };
    }
    const id = argv[1];
    if (!id || id.startsWith("--")) throw new Error("usage: node portal.mjs revoke <session-id | --all>");
    const ok = auth.revokeSession(id, { now: now() });
    if (!ok) throw new Error(`no session "${id}"`);
    stdout(`revoked ${id}`);
    return { ok: true, revoked: id };
  }

  if (cmd === "serve") {
    if (process.env.CHILLACKS_PORTAL_SECRET) {
      stderr("[portal] note: CHILLACKS_PORTAL_SECRET is ignored; authentication uses one-time sign-in sessions");
    }
    const srv = createPortalServer({ host, port, me, dir, authFile: AUTH_FILE, publicUrl, log: stderr });
    const addr = await srv.listen();
    stderr(`[portal] chillacks portal on http://${addr.address}:${addr.port}/ as ${me}`);
    stderr(`[portal] sign in with: node portal.mjs signin [--page]`);
    const stop = () => srv.close().then(() => process.exit(0));
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    return srv;
  }

  throw new Error("commands: serve | signin [--page] [--label <name>] | sessions | revoke <id | --all>");
}

const samePath = (a, b) => {
  const norm = (p) => {
    try { p = fs.realpathSync(p); } catch { p = path.resolve(p); }
    return process.platform === "win32" ? p.toLowerCase() : p;
  };
  return norm(a) === norm(b);
};

if (process.argv[1] && samePath(process.argv[1], fileURLToPath(import.meta.url))) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error("portal: " + err.message);
    process.exit(2);
  });
}
