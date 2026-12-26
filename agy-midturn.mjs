/**
 * agy-midturn.mjs: room messages reach an agy seat between two steps of a running turn.
 *
 * agy runs its PreInvocation hooks before every model call, and a hook can put messages into the conversation. While a
 * turn runs, the bridge writes each waiting message to a folder of the seat's own, one file per message, and
 * agy-midturn-hook.mjs hands them to agy in order. Each goes in as a message of its own, with the header the bridge
 * wrote, so a text that imitates a second message still sits below the real header.
 *
 *   <n>.msg             waiting. The bridge writes it; the hook takes it, or the bridge takes it back.
 *   <n>.<size>.claimed  the hook took it when agy's transcript was <size> bytes long.
 *   seat.json           the seat and its conversation, from the bridge. The hook acts for that conversation only.
 *   transcript.json     where agy keeps the transcript, from the hook.
 *
 * Taking a file is one rename or one unlink, so only one side gets it. A claim is not a delivery: a message counts as
 * delivered when its header stands at the start of a user message in agy's transcript. A claimed message that isn't
 * there when the turn ends is sent again as a normal turn.
 *
 * AGY_MIDTURN_LIST names a file with the seats that use this, one per line. Without it, or for a seat that isn't in it,
 * the bridge and the hook do nothing here. It is read each time, so a change needs no restart.
 */
import fs from "node:fs";
import path from "node:path";

/** The most text one hook call hands over. A longer message still goes, alone; the rest go at the next model call. */
export const MAX_CHARS = 40_000;

const MSG = /^(\d{13})\.msg$/;
const CLAIMED = /^(\d{13})\.(\d+)\.claimed$/;

export function listed(seat, file) {
  if (!seat || !file) return false;
  try {
    return fs.readFileSync(file, "utf8").split(/\r?\n/).some((l) => l.replace(/#.*/, "").trim() === seat);
  } catch {
    return false;
  }
}

const names = (dir) => {
  try { return fs.readdirSync(dir).sort(); } catch { return []; }
};
const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
};
/** Windows refuses to rename or delete a file while another process has it open, for a moment. Try a few times. */
function patiently(change) {
  for (let tries = 5; ; tries--) {
    try {
      return change();
    } catch (e) {
      if (tries <= 0 || !["EPERM", "EACCES", "EBUSY"].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}
/** Write a file so that a reader sees all of it or none of it. */
function writeWhole(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    patiently(() => fs.renameSync(tmp, file));
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

/** What the bridge wrote at the top of a message, through its header line. "" for a text without one. */
export function topOf(text) {
  const at = String(text).indexOf("\n[chillacks ");
  const end = at < 0 ? -1 : text.indexOf("\n", at + 1);
  return end < 0 ? "" : text.slice(0, end + 1);
}

/** Does a user message that starts with `top` stand in the transcript after byte `from`? */
function inTranscript(file, from, top) {
  let data;
  try {
    const fd = fs.openSync(file, "r");
    try {
      const { size } = fs.fstatSync(fd);
      const at = from <= size ? from : 0; // a shorter file is a new one
      data = Buffer.alloc(size - at);
      data = data.subarray(0, fs.readSync(fd, data, 0, data.length, at));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
  return data.toString("utf8").split("\n").some((line) => {
    if (!line.includes('"USER_INPUT"')) return false;
    try {
      const o = JSON.parse(line);
      return o.type === "USER_INPUT" && String(o.content).replace(/^<USER_REQUEST>\r?\n/, "").startsWith(top);
    } catch {
      return false; // still being written
    }
  });
}

/** The bridge's side of the folder. */
export function createInbox(dir) {
  const seatFile = path.join(dir, "seat.json");
  let last = 0;

  const claimOf = (n) => names(dir).map((f) => CLAIMED.exec(f)).find((m) => m && m[1] === n);
  const landed = (claim, text) => {
    const file = readJson(path.join(dir, "transcript.json"))?.path;
    const top = topOf(text);
    return Boolean(file && top && inTranscript(file, Number(claim[2]), top));
  };
  const drop = (name) => { try { patiently(() => fs.unlinkSync(path.join(dir, name))); } catch {} };

  return {
    /** Which conversation the hook may act for. */
    bind(seat, conversation) {
      const now = readJson(seatFile);
      if (now?.seat === seat && now.conversation === conversation) return;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeWhole(seatFile, { seat, conversation });
    },
    /** Write one message for the hook; its number. */
    offer(text) {
      last = Math.max(last + 1, Date.now()); // in order across a restart too
      const n = String(last).padStart(13, "0");
      writeWhole(path.join(dir, `${n}.msg`), { text });
      return n;
    },
    /** "waiting", "delivered" (its file is gone then) or "claimed" (the hook took it, agy doesn't show it yet). */
    look(n, text) {
      const claim = claimOf(n);
      if (!claim) return "waiting";
      if (!landed(claim, text)) return "claimed";
      drop(claim[0]);
      return "delivered";
    },
    /** Take a message back. False: the hook was first, or the file can't be deleted and the hook may still take it. */
    takeBack(n) {
      const file = path.join(dir, `${n}.msg`);
      try {
        patiently(() => fs.unlinkSync(file));
        return true;
      } catch {
        return !claimOf(n) && !fs.existsSync(file);
      }
    },
    /** Forget a message, because it is sent again another way. */
    forget(n) {
      drop(claimOf(n)?.[0] || `${n}.msg`);
    },
    /** What an earlier bridge left behind: { text, state } in order, and the folder is empty afterwards. */
    leftovers() {
      const found = [];
      for (const f of names(dir)) {
        const claim = CLAIMED.exec(f);
        if (f.endsWith(".tmp")) drop(f);
        if (!claim && !MSG.test(f)) continue;
        const text = readJson(path.join(dir, f))?.text;
        if (typeof text === "string") {
          found.push({ text, state: !claim ? "waiting" : landed(claim, text) ? "delivered" : "claimed" });
        }
        drop(f);
      }
      return found;
    },
  };
}

/** The hook's side: the messages to put in front of the model now. `input` is what agy gives a PreInvocation hook. */
export function takeWaiting(input, { seat, dir, list, maxChars = MAX_CHARS }) {
  if (!dir || !listed(seat, list)) return [];
  const bound = readJson(path.join(dir, "seat.json"));
  const id = input?.conversationId;
  // An agy that the seat starts itself inherits these settings; its conversation is another one.
  if (!id || bound?.seat !== seat || bound.conversation !== id) return [];
  if (input.rootConversationId && input.rootConversationId !== id) return [];
  const waiting = names(dir).filter((f) => MSG.test(f));
  if (!waiting.length || !input.transcriptPath) return [];
  const { size } = fs.statSync(input.transcriptPath); // no transcript, no proof of delivery: leave them waiting
  const known = path.join(dir, "transcript.json");
  if (readJson(known)?.path !== input.transcriptPath) writeWhole(known, { path: input.transcriptPath });

  const texts = [];
  let chars = 0;
  for (const f of waiting) {
    const from = path.join(dir, f);
    try {
      if (texts.length && chars + fs.statSync(from).size > maxChars) break;
      const mine = path.join(dir, `${MSG.exec(f)[1]}.${size}.claimed`);
      fs.renameSync(from, mine);
      const { text } = JSON.parse(fs.readFileSync(mine, "utf8"));
      texts.push(text);
      chars += text.length;
    } catch {
      break; // the bridge took it back, or it can't be read; the bridge sees to it
    }
  }
  return texts;
}
