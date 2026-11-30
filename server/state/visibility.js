// Other players' picks are private until their match locks: GET /api/state only
// shows a pick on a match (or bracket game) that is closed under the same rule
// that stops new picks (locks.js isClosed). Your own picks are always visible, and
// global admins see everything.
//
// Which picks are visible changes over time as matches lock, so every answer
// carries a "lock stamp" naming the set of visible picks; a poll sends back the
// stamp it has, and the server adds the picks that became visible since.
const crypto = require("crypto");
const { isClosed, previousMatchMap, findGameMatch, gamesNotNeeded, MATCH_KEY_RE, BRACKET_KEY_RE } = require("./locks");

const PICK_DOMAINS = ["predictionsByProfile", "bracketPicksByProfile", "bracketScoreByProfile"];
const RECOMPUTE_MS = 5 * 1000;
const SETTLED_RECHECK_MS = 30 * 60 * 1000;
const STAMPS_KEPT = 100;

const eventOf = (key) => MATCH_KEY_RE.exec(key)?.[1] || BRACKET_KEY_RE.exec(key)?.[1] || null;

// Every pick key anyone has, grouped by event.
function pickKeysByEvent(state) {
  const byEvent = new Map();
  for (const domain of PICK_DOMAINS) {
    for (const picks of Object.values(state[domain] || {})) {
      for (const key of Object.keys(picks || {})) {
        const eventKey = eventOf(key);
        if (!eventKey) continue;
        if (!byEvent.has(eventKey)) byEvent.set(eventKey, new Set());
        byEvent.get(eventKey).add(key);
      }
    }
  }
  return byEvent;
}

const hasResult = (m) => (m?.alliances?.red?.score ?? -1) >= 0 && (m?.alliances?.blue?.score ?? -1) >= 0;

function createVisibility({ getMatches }) {
  // Events whose every match has a result don't change; don't ask TBA about them
  // on every poll.
  const settled = new Map(); // eventKey -> { matches, at }
  const stamps = new Map(); // stamp -> Set of visible keys (recent ones)
  let cached = null; // { updatedAt, at, view }

  async function matchesFor(eventKey) {
    const hit = settled.get(eventKey);
    if (hit && Date.now() - hit.at < SETTLED_RECHECK_MS) return hit.matches;
    try {
      const matches = await getMatches(eventKey);
      if (Array.isArray(matches) && matches.length && matches.every(hasResult)) settled.set(eventKey, { matches, at: Date.now() });
      return Array.isArray(matches) ? matches : null;
    } catch {
      return null; // can't tell: keep that event's picks hidden
    }
  }

  async function compute(state, now) {
    const closed = new Set();
    const byEvent = pickKeysByEvent(state);
    await Promise.all(
      [...byEvent].map(async ([eventKey, keys]) => {
        const matches = await matchesFor(eventKey);
        if (!matches) return;
        const byKey = new Map(matches.map((m) => [m.key, m]));
        const previous = previousMatchMap(matches);
        const overrides = state.adminByEvent?.[eventKey]?.locks || {};
        const notNeeded = gamesNotNeeded(matches);
        for (const key of keys) {
          const game = BRACKET_KEY_RE.exec(key)?.[2];
          if (game && notNeeded.has(game)) {
            closed.add(key); // a game that won't be played is as good as locked
            continue;
          }
          const match = game ? findGameMatch(matches, game) : byKey.get(key);
          if (match && isClosed(match, now, overrides[match.key], previous.get(match.key))) closed.add(key);
        }
      })
    );
    const stamp = crypto.createHash("sha1").update([...closed].sort().join("\n")).digest("hex").slice(0, 12);
    stamps.delete(stamp);
    stamps.set(stamp, closed);
    while (stamps.size > STAMPS_KEPT) stamps.delete(stamps.keys().next().value);
    return { closed, stamp };
  }

  // The current view for a document version, recomputed at most every few seconds.
  async function view(state, updatedAt, now = Date.now()) {
    if (cached && cached.updatedAt === updatedAt && now - cached.at < RECOMPUTE_MS) return cached.view;
    const result = await compute(state, now);
    cached = { updatedAt, at: now, view: result };
    return result;
  }

  return { view, visibleAt: (stamp) => stamps.get(stamp) || null };
}

// One player's picks as `viewer` may see them.
function visiblePicks(picks, closed) {
  return Object.fromEntries(Object.entries(picks || {}).filter(([key]) => closed.has(key)));
}

function redactPicks(state, viewerSub, closed) {
  const copy = { ...state };
  for (const domain of PICK_DOMAINS) {
    copy[domain] = Object.fromEntries(Object.entries(state[domain] || {}).map(([sub, picks]) => [sub, sub === viewerSub ? picks : visiblePicks(picks, closed)]));
  }
  return copy;
}

// A poll's patch, cut down to what `viewerSub` may see - plus, when the set of
// locked picks changed since the caller's stamp, those players' visible picks again.
function redactPickPatch(patch, state, viewerSub, closed, previouslyClosed) {
  const out = { ...patch };
  for (const domain of PICK_DOMAINS) {
    const entry = patch[domain];
    const result = entry && !entry.value ? { ...entry } : entry ? { set: {} } : {};
    if (entry?.value) {
      // A whole-domain change: resend everyone's visible picks.
      for (const [sub, picks] of Object.entries(state[domain] || {})) result.set[sub] = sub === viewerSub ? picks : visiblePicks(picks, closed);
    } else if (entry) {
      if (entry.set) result.set = Object.fromEntries(Object.entries(entry.set).map(([sub, picks]) => [sub, sub === viewerSub ? picks : visiblePicks(picks, closed)]));
      if (entry.deep) {
        result.deep = {};
        for (const [sub, inner] of Object.entries(entry.deep)) {
          if (sub === viewerSub) {
            result.deep[sub] = inner;
            continue;
          }
          const set = Object.fromEntries(Object.entries(inner.set || {}).filter(([key]) => closed.has(key)));
          const unset = (inner.unset || []).filter((key) => closed.has(key) || previouslyClosed?.has(key));
          if (Object.keys(set).length || unset.length) result.deep[sub] = { ...(Object.keys(set).length ? { set } : {}), ...(unset.length ? { unset } : {}) };
        }
        if (!Object.keys(result.deep).length) delete result.deep;
      }
    }
    if (previouslyClosed) {
      // Picks that became visible (or hidden again) since the caller's stamp.
      for (const [sub, picks] of Object.entries(state[domain] || {})) {
        if (sub === viewerSub) continue;
        const changed = Object.keys(picks || {}).some((key) => closed.has(key) !== previouslyClosed.has(key));
        if (!changed) continue;
        (result.set ||= {})[sub] = visiblePicks(picks, closed);
        if (result.deep) delete result.deep[sub];
      }
    }
    if (result.set && !Object.keys(result.set).length) delete result.set;
    if (result.deep && !Object.keys(result.deep).length) delete result.deep;
    if (result.set || result.unset || result.deep) out[domain] = result;
    else delete out[domain];
  }
  return out;
}

// For whole-document writes from non-admins: their copy never had others' hidden
// picks, so put the stored ones back before checking what they changed. Anything
// they did send for someone else still counts (and is refused by authorize.js).
function restoreHiddenPicks(current, incoming, sub) {
  const copy = { ...incoming };
  for (const domain of PICK_DOMAINS) {
    const merged = { ...(incoming[domain] || {}) };
    for (const [owner, picks] of Object.entries(current[domain] || {})) {
      if (owner === sub) continue;
      merged[owner] = Object.prototype.hasOwnProperty.call(merged, owner) ? { ...picks, ...merged[owner] } : picks;
    }
    copy[domain] = merged;
  }
  return copy;
}

module.exports = { createVisibility, redactPicks, redactPickPatch, restoreHiddenPicks, PICK_DOMAINS };
