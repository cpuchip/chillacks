/* conv.mjs: conversations in the room, for the portal's sidebar.
 *
 * Every archived message belongs to one conversation, named by a key:
 *   all            #all broadcasts, statuses and ledger records (the "All" view shows every message, whatever its key)
 *   #name          a channel
 *   dm:a|b         a DM between two seats (names sorted)
 *   group:a|b|c    a group DM (names sorted)
 *
 * The functions above createConvIndex are pure and self-contained: the portal inlines their source into the room
 * page (CLIENT_LIB), so the browser computes keys, unread counts and send targets with the same code the tests run.
 * Zero dependencies.
 */

export const TAIL_MAX = 20; // unread is counted over each conversation's last 20 messages from others
export const IDLE_DAYS = 7; // a row idle longer than this folds under "show older"
export const GROUP_MAX = 8; // the hub's limit on a group DM, the sender included
export const REPLY_WINDOW_MS = 24 * 3600 * 1000; // a 1:1 reply this soon after the owner wrote in a group counts as a reply to it
export const REACT_EMOJIS = ["👀", "👍", "✅", "❤️", "😄", "🎉"];
export const DEFAULT_ACK_EMOJI = "✅";

/** Return the emoji a legacy ack maps to when it should show as a badge, or null when it has words and stays a line. */
export function ackReactionEmoji(m) {
  if (!m || m.kind !== "ack" || !Number.isFinite(Number(m.ref))) return null;
  const txt = String(m.text == null ? "" : m.text).trim();
  if (!txt || txt === "ack #" + Number(m.ref)) return DEFAULT_ACK_EMOJI;
  if (REACT_EMOJIS.includes(txt)) return txt;
  return null;
}

/** Whether `actor` may see (and react to) message `m`. Visibility of reactions follows the target message. */
export function canSeeMessage(actor, m) {
  if (!actor || !m || typeof m !== "object") return false;
  if (Array.isArray(m.group) && m.group.length) return m.group.includes(actor);
  if (m.to) return String(m.from) === actor || String(m.to) === actor;
  return true;
}

/** Apply one reaction record (or badge-form legacy ack) into a Map<ref, Map<emoji, Set<actor>>>.
 *  Returns true if the active set changed, false if it was a no-op or invalid. */
export function applyReaction(map, m) {
  if (!map || !m || typeof m !== "object") return false;
  const ref = Number(m.ref);
  if (!Number.isFinite(ref) || ref <= 0) return false;
  const from = m.from == null ? "" : String(m.from);
  if (!from) return false;
  let emoji = null;
  let remove = false;
  if (m.kind === "react") {
    emoji = typeof m.emoji === "string" ? m.emoji : "";
    if (!REACT_EMOJIS.includes(emoji)) return false;
    remove = m.remove === true;
  } else if (m.kind === "ack") {
    emoji = ackReactionEmoji(m);
    if (!emoji) return false;
  } else {
    return false;
  }
  let byEmoji = map.get(ref);
  if (remove) {
    if (!byEmoji) return false;
    const set = byEmoji.get(emoji);
    if (!set || !set.delete(from)) return false;
    if (!set.size) byEmoji.delete(emoji);
    if (!byEmoji.size) map.delete(ref);
    return true;
  }
  if (!byEmoji) map.set(ref, (byEmoji = new Map()));
  let set = byEmoji.get(emoji);
  if (!set) byEmoji.set(emoji, (set = new Set()));
  if (set.has(from)) return false;
  set.add(from);
  return true;
}

/** The conversation a message belongs to. */
export function convKey(m) {
  if (!m || typeof m !== "object") return "all";
  if (Array.isArray(m.group) && m.group.length) return "group:" + [...new Set(m.group.map(String))].sort().join("|");
  if (m.to) return "dm:" + [String(m.from), String(m.to)].sort().join("|");
  if (m.channel) return "#" + String(m.channel);
  return "all";
}

export function convKind(key) {
  if (typeof key !== "string") return "all";
  if (key.startsWith("#")) return "channel";
  if (key.startsWith("dm:")) return "dm";
  if (key.startsWith("group:")) return "group";
  return "all";
}

/** The seats in a DM or group conversation; none for a channel or all. */
export function convMembers(key) {
  const kind = convKind(key);
  if (kind !== "dm" && kind !== "group") return [];
  return [...new Set(key.slice(key.indexOf(":") + 1).split("|").filter(Boolean))];
}

export function newConv(key) {
  return { key, kind: convKind(key), members: convMembers(key), count: 0, first_id: null, first_from: null, last_id: 0, last_ts: null, tail: [] };
}

/** Count one message into a conversation. A message the conversation already has (by id) changes nothing, so the
 *  live stream's backlog can be fed through after the index without counting twice. Only ordinary messages from
 *  someone other than `me` count toward unread: acks, statuses and ledger records do not. */
export function bumpConv(c, m, me) {
  const id = Number(m && m.id);
  if (!Number.isFinite(id) || id <= c.last_id) return false;
  c.count++;
  if (c.first_id == null) {
    c.first_id = id;
    c.first_from = m.from == null ? null : String(m.from);
  }
  c.last_id = id;
  c.last_ts = m.ts || c.last_ts;
  if (!m.kind && String(m.from) !== me) {
    c.tail.push(id);
    if (c.tail.length > TAIL_MAX) c.tail.shift();
  }
  return true;
}

/** Unread in a conversation, given the last id read there. At most TAIL_MAX (the page shows that as "20+"). */
export function unreadCount(c, lastRead) {
  if (!c || !Array.isArray(c.tail)) return 0;
  const lr = Number(lastRead) || 0;
  let n = 0;
  for (const id of c.tail) if (id > lr) n++;
  return n;
}

export function listNames(a) {
  if (a.length <= 1) return a[0] || "";
  return a.slice(0, -1).join(", ") + " and " + a[a.length - 1];
}

/** What the composer sends in a conversation, and the line that says who receives it. In a conversation between
 *  agents that the owner is not in, the send is a JOIN: it goes to all of them as a group DM with the owner, which
 *  the hub creates. */
export function sendTargetFor(key, me) {
  const kind = convKind(key);
  if (kind === "all") return { body: {}, label: "to #all: everyone in the room", join: false };
  if (kind === "channel") return { body: { channel: key.slice(1) }, label: "to " + key + ": its members", join: false };
  const members = convMembers(key);
  if (members.includes(me)) {
    const others = members.filter((n) => n !== me);
    if (!others.length) return { body: { to: me }, label: "to yourself", join: false };
    if (others.length === 1) return { body: { to: others[0] }, label: "to " + others[0], join: false };
    return { body: { to: others.join(",") }, label: "to the group: " + listNames([...others, "you"]), join: false };
  }
  const over = members.length + 1 > GROUP_MAX;
  return {
    body: { to: members.join(",") },
    label: over
      ? "Join: " + members.length + " seats are here; with you that is over the group limit of " + GROUP_MAX
      : "Join: sends to " + listNames([...members, "you"]),
    join: true,
    over,
  };
}

/** Split rows into those active within IDLE_DAYS and the older ones, each newest first. */
export function foldIdle(rows, nowMs, tsOf) {
  const cut = nowMs - IDLE_DAYS * 24 * 3600 * 1000;
  const t = (r) => {
    const v = Date.parse(tsOf(r) || "");
    return Number.isFinite(v) ? v : 0;
  };
  const sorted = [...rows].sort((a, b) => t(b) - t(a));
  return { fresh: sorted.filter((r) => t(r) >= cut), old: sorted.filter((r) => t(r) < cut) };
}

export const CLIENT_LIB = [
  `const TAIL_MAX = ${TAIL_MAX}, IDLE_DAYS = ${IDLE_DAYS}, GROUP_MAX = ${GROUP_MAX}, REACT_EMOJIS = ${JSON.stringify(REACT_EMOJIS)}, DEFAULT_ACK_EMOJI = ${JSON.stringify(DEFAULT_ACK_EMOJI)};`,
  ackReactionEmoji,
  canSeeMessage,
  applyReaction,
  convKey,
  convKind,
  convMembers,
  newConv,
  bumpConv,
  unreadCount,
  listNames,
  sendTargetFor,
  foldIdle,
]
  .map((f) => (typeof f === "string" ? f : f.toString()))
  .join("\n");

/** The portal's index of the archive: one pass at start, then fed each new line the tail reads. It keeps where each
 *  line sits in the file (offset and length), not the messages, so paging back reads only the lines it returns. */
export function createConvIndex(me) {
  let convs, entries, all, senders, groupsOfMe, reactions;
  function reset() {
    convs = new Map(["all"].map((k) => [k, newConv(k)]));
    entries = new Map(); // key -> [{ id, off, len }]
    all = [];
    senders = new Map(); // name -> last ts it sent
    groupsOfMe = new Map(); // seat -> Set of group keys the owner started that hold it
    reactions = new Map(); // ref -> Map<emoji, Set<actor>>
  }
  reset();

  function replies(m, key, c) {
    if (m.kind) return; // acks, statuses and ledger records are not replies
    const from = String(m.from);
    const t = Date.parse(m.ts || "");
    if (c && c.kind === "group" && c.first_from === me) {
      if (from === me) c.my_last = t;
      else c.replies.group++;
      return;
    }
    if (key.startsWith("dm:") && from !== me && String(m.to) === me) {
      for (const gk of groupsOfMe.get(from) || []) {
        const g = convs.get(gk);
        if (Number.isFinite(g.my_last) && t >= g.my_last && t - g.my_last <= REPLY_WINDOW_MS) g.replies.direct++;
      }
    }
  }

  function add(m, off, len) {
    if (!m || typeof m !== "object" || !Number.isFinite(Number(m.id))) return;
    // Reactions are archived for the portal, but never count as messages, unread, or last lines.
    if (m.kind === "react") {
      applyReaction(reactions, m);
      return;
    }
    if (m.kind === "ack") {
      applyReaction(reactions, m);
    }
    // Every line read is indexed: the tail never reads a line twice, so there is nothing to skip here. (bumpConv
    // skips counting an id at or below the last, which only an archive written out of order would hold.)
    const e = { id: Number(m.id), off, len };
    bumpConv(convs.get("all"), m, me);
    all.push(e);
    if (m.from != null) senders.set(String(m.from), m.ts || null);
    const key = convKey(m);
    let c = null;
    if (key !== "all") {
      c = convs.get(key);
      if (!c) {
        c = newConv(key);
        convs.set(key, c);
        entries.set(key, []);
      }
      bumpConv(c, m, me);
      entries.get(key).push(e);
      // a group the owner started: count how its seats answer (the evidence for keeping the group upgrade)
      if (c.kind === "group" && c.count === 1 && String(m.from) === me) {
        c.replies = { group: 0, direct: 0 };
        for (const n of c.members) {
          if (n === me) continue;
          if (!groupsOfMe.has(n)) groupsOfMe.set(n, new Set());
          groupsOfMe.get(n).add(key);
        }
      }
    }
    replies(m, key, c);
  }

  /** Up to `limit` entries of a conversation with id below `before`, oldest first, and whether older ones remain. */
  function page(key, before = Infinity, limit = 100) {
    const list = key === "all" ? all : entries.get(key) || [];
    let i = list.length;
    while (i > 0 && list[i - 1].id >= before) i--;
    const start = Math.max(0, i - limit);
    return { entries: list.slice(start, i), more: start > 0 };
  }

  function list() {
    return [...convs.values()].map((c) => ({
      key: c.key,
      kind: c.kind,
      members: c.members,
      count: c.count,
      last_id: c.last_id,
      last_ts: c.last_ts,
      tail: c.tail,
      started_by_me: c.kind === "group" && c.first_from === me,
      ...(c.replies ? { replies: { ...c.replies } } : {}),
    }));
  }

  function reactionsFor(ids) {
    const out = {};
    for (const rawId of ids || []) {
      const id = Number(rawId);
      const byEmoji = reactions.get(id);
      if (!byEmoji || !byEmoji.size) continue;
      const obj = {};
      for (const emoji of REACT_EMOJIS) {
        const set = byEmoji.get(emoji);
        if (set && set.size) obj[emoji] = [...set];
      }
      if (Object.keys(obj).length) out[id] = obj;
    }
    return out;
  }

  return {
    add,
    page,
    list,
    reset,
    reactionsFor,
    get: (key) => convs.get(key),
    seats: () => [...senders].map(([name, last_ts]) => ({ name, last_ts })),
    get size() {
      return all.length;
    },
  };
}
