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
  return `<header class="nav"><h1>CHILLACKS</h1><nav>${link("/", "Room", "room")}${link("/seats", "Seats", "seats")}${link("/sessions", "Sessions", "sessions")}</nav>${extra}</header>`;
}

function pageShell(title, active, body, script = "") {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>${SHARED_CSS}</style></head><body>${active ? navHeader(active) : ""}<main class="wrap">${body}</main>${script ? `<script>${script}</script>` : ""}</body></html>`;
}

function signinConfirmPage(code) {
  return pageShell(
    "chillacks sign in",
    "",
    `<div class="card"><h2>Sign in to chillacks</h2><p>This link signs this browser in to the chillacks portal. It works once.</p><form method="post" action="/signin"><input type="hidden" name="code" value="${esc(code)}"><button type="submit" class="go">Sign in</button></form></div>`,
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

function renderSessionsPage(sessions, currentId) {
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
  return pageShell("chillacks sessions", "sessions", `${actions}${rows}`, script);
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
    --warm:#e0a458; --me:#7fc9a8; --dm:#c9a8e0; --ack:#5f5a6e; --all:#6e9fc9;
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
  .chip.on{color:var(--ink);border-color:var(--warm)}
  main{flex:1;display:flex;min-height:0}
  #feed{flex:1;overflow-y:auto;padding:10px 12px 4px}
  .msg{padding:5px 8px;border-radius:6px;margin-bottom:2px}
  .msg:hover{background:var(--panel)}
  .meta{font:11px ui-monospace,monospace;color:var(--dim);display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}
  .meta .from{color:var(--ink);font-weight:600}
  .meta .from.me{color:var(--me)}
  .badge{border-radius:4px;padding:0 6px;font-size:10px;letter-spacing:.06em}
  .text{white-space:pre-wrap;overflow-wrap:anywhere;margin-top:1px}
  .msg.ack{opacity:.55}.msg.ack .text{font-style:italic}
  aside{width:230px;border-left:1px solid var(--line);padding:10px;overflow-y:auto;background:var(--panel);
        font-size:12.5px}
  aside h2{font-size:10.5px;letter-spacing:.14em;color:var(--dim);margin:10px 0 4px;font-weight:600}
  aside ul{list-style:none}
  aside li{padding:1.5px 0;color:var(--ink)}
  aside .sub{color:var(--dim);font-size:11px}
  #newgroup{display:flex;gap:4px;margin-top:4px}
  #newgroup input{flex:1;min-width:0}
  footer{display:flex;gap:6px;padding:8px 12px;border-top:1px solid var(--line);background:var(--panel)}
  select,input,textarea,button{background:var(--bg);color:var(--ink);border:1px solid var(--line);
        border-radius:6px;font:inherit;padding:6px 8px}
  textarea{flex:1;resize:none;height:38px}
  button{cursor:pointer}
  button.warm{border-color:var(--warm);color:var(--warm)}
  #aside-toggle{display:none}
  @media (max-width:720px){
    aside{position:fixed;right:0;top:41px;bottom:0;transform:translateX(100%);transition:transform .18s;z-index:2}
    aside.open{transform:none}
    #aside-toggle{display:block;margin-left:auto}
  }
</style>
<header>
  <h1>CHILLACKS</h1>
  <nav><a href="/" class="on">Room</a><a href="/seats">Seats</a><a href="/sessions">Sessions</a></nav>
  <div id="chips"></div>
  <button class="chip" id="aside-toggle">room &#9656;</button>
</header>
<main>
  <div id="feed"></div>
  <aside id="aside">
    <h2>PRESENT</h2><ul id="members"></ul>
    <h2>WORKING GROUPS</h2><ul id="channels"></ul>
    <div id="newgroup"><input id="gname" placeholder="new group"><button id="gjoin">join</button></div>
    <h2>CLAIMS</h2><ul id="claims"></ul>
  </aside>
</main>
<footer>
  <select id="dest"><option value="">#all</option></select>
  <textarea id="text" placeholder="message... (Enter sends, Shift+Enter newline)"></textarea>
  <button class="warm" id="send">send</button>
</footer>
<script>
const $=s=>document.querySelector(s);
const feed=$("#feed"), chipsEl=$("#chips"), destEl=$("#dest");
let ME="michael", filter="ALL";
const scopes=new Map();

function scopeOf(m){
  if(m.kind==="ack") return "ack";
  if(m.to) return (m.from===ME||m.to===ME)?"dm:me":"dm";
  if(m.channel) return "#"+m.channel;
  return "#all";
}
function badgeColor(s){
  if(s==="#all") return "var(--all)";
  if(s.startsWith("dm")) return "var(--dm)";
  if(s==="ack") return "var(--ack)";
  let h=0; for(const c of s) h=(h*31+c.charCodeAt(0))%360;
  return "hsl("+h+" 45% 62%)";
}
function addChip(label){
  if(scopes.has(label)) return;
  scopes.set(label,1);
  const b=document.createElement("button");
  b.className="chip"+(label==="ALL"?" on":""); b.textContent=label;
  b.onclick=()=>{filter=label;[...chipsEl.children].forEach(c=>c.classList.toggle("on",c===b));render();};
  chipsEl.appendChild(b);
}
addChip("ALL");

const msgs=[];
function row(m){
  const s=scopeOf(m);
  const div=document.createElement("div");
  div.className="msg"+(m.kind==="ack"?" ack":"");
  div.dataset.scope=s;
  const meta=document.createElement("div"); meta.className="meta";
  const t=document.createElement("span"); t.textContent=(m.ts||"").slice(11,19);
  const f=document.createElement("span"); f.className="from"+(m.from===ME?" me":""); f.textContent=m.from;
  const b=document.createElement("span"); b.className="badge";
  b.textContent=m.to?("-> "+m.to):(s==="ack"?"ack #"+m.ref:s);
  b.style.color=badgeColor(s); b.style.border="1px solid "+badgeColor(s);
  const id=document.createElement("span"); id.textContent="#"+m.id; id.style.opacity=.5;
  meta.append(t,f,b,id);
  const tx=document.createElement("div"); tx.className="text"; tx.textContent=m.text;
  div.append(meta,tx);
  return div;
}
function visible(m){
  if(filter==="ALL") return true;
  const s=scopeOf(m);
  if(filter==="DM") return s.startsWith("dm");
  return s===filter;
}
function render(){
  feed.replaceChildren(...msgs.filter(visible).map(row));
  feed.scrollTop=feed.scrollHeight;
}
function ingest(m,live){
  msgs.push(m); if(msgs.length>500) msgs.shift();
  const s=scopeOf(m);
  addChip(s.startsWith("dm")?"DM":s);
  if(live){ if(visible(m)){feed.appendChild(row(m));feed.scrollTop=feed.scrollHeight;} }
}
const es=new EventSource("/events");
let primed=false; const pre=[];
es.onmessage=e=>{const m=JSON.parse(e.data); if(!primed){pre.push(m);clearTimeout(window.__p);window.__p=setTimeout(()=>{primed=true;pre.forEach(x=>ingest(x,false));render();},250);}else ingest(m,true);};

async function state(){
  try{
    const r=await fetch("/state");
    if(r.status===401){location.reload();return;}
    const j=await r.json(); ME=j.me||ME;
    $("#members").replaceChildren(...(j.members||[]).map(n=>{const li=document.createElement("li");li.textContent=n+(n===ME?" (you)":"");if(n===ME)li.style.color="var(--me)";return li;}));
    const chans=Object.entries(j.channels||{});
    $("#channels").replaceChildren(...(chans.length?chans.map(([c,m])=>{const li=document.createElement("li");li.textContent="#"+c;const s=document.createElement("div");s.className="sub";s.textContent=m.join(", ");li.appendChild(s);return li;}):[Object.assign(document.createElement("li"),{textContent:"(none forming)",className:"sub"})]));
    $("#claims").replaceChildren(...(Object.entries(j.claims||{}).map(([r0,c])=>{const li=document.createElement("li");li.textContent=r0;const s=document.createElement("div");s.className="sub";s.textContent="held by "+c.by;li.appendChild(s);return li;})));
    const cur=destEl.value;
    const mkOpt=(v,l)=>{const o=document.createElement("option");o.value=v;o.textContent=l;return o;};
    const opts=[mkOpt("","#all")];
    for(const [c] of chans) opts.push(mkOpt("#"+c,"#"+c));
    for(const n of j.members||[]) if(n!==ME) opts.push(mkOpt("@"+n,"DM "+n));
    destEl.replaceChildren(...opts);
    if([...destEl.options].some(o=>o.value===cur)) destEl.value=cur;
  }catch{}
}
state(); setInterval(state,5000);

async function send(){
  const text=$("#text").value.trim(); if(!text) return;
  const d=destEl.value; const body={text};
  if(d.startsWith("@")) body.to=d.slice(1); else if(d.startsWith("#")) body.channel=d.slice(1);
  const r=await fetch("/send",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
  if(r.status===401){location.reload();return;}
  if(r.ok) $("#text").value="";
}
$("#send").onclick=send;
$("#text").addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();send();}});
$("#gjoin").onclick=async()=>{
  const c=$("#gname").value.trim(); if(!c) return;
  await fetch("/channel",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({action:"join",channel:c})});
  $("#gname").value=""; state();
};
$("#aside-toggle").onclick=()=>$("#aside").classList.toggle("open");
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
  const TOKEN = token || readTokenFromFile(TOKENS_FILE, me);
  if (!TOKEN) {
    throw new Error(`portal: no token for "${me}" in ${TOKENS_FILE} (run: node tokens.mjs add ${me})`);
  }
  const hubHeaders = { "content-type": "application/json", "x-chillacks-token": TOKEN };
  const auth = openAuthStore(AUTH_FILE);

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
  let stopped = false;
  let presenceAbort = null;
  async function presenceLoop() {
    let backoff = 1000;
    while (!stopped) {
      presenceAbort = new AbortController();
      try {
        const res = await fetchImpl(`${hub}/stream?agent=${encodeURIComponent(me)}&box=${encodeURIComponent(os.hostname())}&client=portal`, {
          headers: hubHeaders,
          signal: presenceAbort.signal,
        });
        if (!res.ok) throw new Error(`stream ${res.status}`);
        log(`[portal] present in the room as ${me}`);
        backoff = 1000;
        const reader = res.body.getReader();
        for (;;) {
          const { done } = await reader.read();
          if (done || stopped) break;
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
  let offset = fs.existsSync(ARCHIVE) ? fs.statSync(ARCHIVE).size : 0;

  function dropSessionWatchers(sessionId) {
    for (const w of [...watchers]) {
      if (sessionId === null || w.sessionId === sessionId) {
        clearInterval(w.ping);
        watchers.delete(w);
        try { w.res.end(); } catch {}
      }
    }
  }

  function dropInvalidWatchers() {
    const t = now();
    for (const w of [...watchers]) {
      if (!auth.verify(w.sessionToken, { now: t })) {
        dropSessionWatchers(w.sessionId);
      }
    }
  }

  function backlog(n = 100) {
    if (!fs.existsSync(ARCHIVE)) return [];
    const lines = fs.readFileSync(ARCHIVE, "utf8").split("\n").filter(Boolean);
    offset = fs.statSync(ARCHIVE).size;
    const secrets = collectReadableTokens(TOKENS_FILE, TOKEN);
    const out = [];
    for (const line of lines.slice(-n)) {
      try { out.push(redactDeep(JSON.parse(line), secrets)); } catch {}
    }
    return out;
  }

  function pumpNew() {
    if (!fs.existsSync(ARCHIVE)) return;
    const size = fs.statSync(ARCHIVE).size;
    if (size < offset) offset = 0;
    if (size === offset) return;
    const fd = fs.openSync(ARCHIVE, "r");
    const buf = Buffer.alloc(size - offset);
    fs.readSync(fd, buf, 0, buf.length, offset);
    fs.closeSync(fd);
    offset = size;
    const t = now();
    const secrets = collectReadableTokens(TOKENS_FILE, TOKEN);
    for (const line of buf.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      let m;
      try { m = redactDeep(JSON.parse(line), secrets); } catch { continue; }
      for (const w of [...watchers]) {
        if (!auth.verify(w.sessionToken, { now: t })) {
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
      const r = await fetchImpl(`${hub}${p}`, {
        method: "POST",
        headers: hubHeaders,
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
    p === "/events" || p === "/state" || p === "/send" || p === "/channel" || p === "/ack" || p.startsWith("/api/");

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

    // One-time sign-in: GET shows one button (does NOT spend code); POST redeems once.
    if (route === "/signin") {
      if (req.method === "GET") {
        const qCode = url.searchParams.get("code") || "";
        if (!qCode) return sendHtml(res, 200, signedOutPage("Open a fresh sign-in link to continue."));
        if (!auth.peekCode(qCode, { now: t })) {
          return sendHtml(res, 403, signedOutPage("That link was already used or has expired. Ask for a new one."));
        }
        return sendHtml(res, 200, signinConfirmPage(qCode));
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

    // Every other route requires a valid non-revoked, non-expired session cookie.
    const rawCookie = parseCookies(req)[COOKIE_NAME] || "";
    const session = rawCookie ? auth.verify(rawCookie, { now: t }) : null;
    if (!session) {
      if (req.method === "GET" && !isApiRoute(route)) {
        return sendHtml(res, 401, signedOutPage());
      }
      return sendJson(res, 401, { error: "unauthorized" });
    }

    // State-changing browser requests must be same-origin JSON (CSRF defense).
    if (req.method !== "GET" && req.method !== "HEAD") {
      if (!isSameOrigin(req, { publicOrigin, secure })) {
        return sendJson(res, 403, { error: "cross_origin" });
      }
      if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
        return sendJson(res, 415, { error: "json_only" });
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
      const watcher = { res, sessionId: session.id, sessionToken: rawCookie, ping: null };
      watcher.ping = setInterval(() => {
        if (!auth.verify(rawCookie, { now: now() })) {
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
        const r = await fetchImpl(`${hub}/roster`, { headers: hubHeaders });
        return sendJson(res, 200, { me, ...(await r.json()) });
      } catch (e) {
        return sendJson(res, 502, { error: `hub unreachable: ${e.message}` });
      }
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
      return sendHtml(res, 200, renderSessionsPage(auth.listSessions({ now: t }), session.id));
    }

    if (req.method === "GET" && route === "/api/sessions") {
      return sendJson(res, 200, { current: session.id, sessions: auth.listSessions({ now: t }) });
    }

    const revokeMatch = /^\/api\/sessions\/([^/]+)\/revoke$/.exec(route);
    if (req.method === "POST" && revokeMatch) {
      let id = "";
      try { id = decodeURIComponent(revokeMatch[1]); } catch { id = ""; }
      const okRev = auth.revokeSession(id, { now: t });
      if (!okRev) return sendJson(res, 404, { error: "session not found" });
      dropSessionWatchers(id);
      const extra = id === session.id ? { "set-cookie": clearCookieHeader({ secure }) } : {};
      return sendJson(res, 200, { ok: true, revoked: id }, extra);
    }

    if (req.method === "POST" && route === "/api/signout") {
      let body = {};
      try { body = JSON.parse((await readBody(req)) || "{}"); } catch {}
      if (body && body.all === true) {
        auth.revokeAll(session.name, { now: t });
        dropSessionWatchers(null);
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
