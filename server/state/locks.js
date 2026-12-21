// Predictions "lock" 10 minutes before a match starts. The browser greys the
// inputs out, but that alone is decorative - anyone can call the API directly -
// so the server re-checks every changed prediction against live TBA data.

const LOCK_WINDOW_MS = 10 * 60 * 1000;
const MAX_EVENTS_PER_WRITE = 5;

const MATCH_KEY_RE = /^(\d{4}[a-z0-9]{1,24})_[a-z0-9]+$/i;
const BRACKET_KEY_RE = /^(\d{4}[a-z0-9]{1,24}):(u[1-7]|l[1-6]|f[1-3])$/;

// Keep in sync with gameIdForMatch/findGameMatch in public/js/scoring.js
// (test/bracket-map.test.js fails if they drift). TBA numbers the 2023+
// double-elimination bracket by *set*: comp_level "sf", set_number 1-13,
// match_number 1 (2 = replay). Finals are set 1, match_number 1-3.
const SF_GAMES = { 1: "u1", 2: "u2", 3: "u3", 4: "u4", 5: "l1", 6: "l2", 7: "u5", 8: "u6", 9: "l3", 10: "l4", 11: "u7", 12: "l5", 13: "l6" };
const F_GAMES = { 1: "f1", 2: "f2", 3: "f3" };

function setNumberOf(match) {
  if (Number.isInteger(match.set_number)) return match.set_number;
  const m = /_(?:qm|ef|qf|sf|f)(\d+)m\d+$/.exec(match.key || "");
  return m ? Number(m[1]) : null;
}

function gameIdForMatch(match) {
  const year = Number(String(match.key || "").slice(0, 4));
  if (year && year < 2023) return null;
  if (match.comp_level === "sf") return SF_GAMES[setNumberOf(match)] || null;
  if (match.comp_level === "f") return F_GAMES[match.match_number] || null;
  return null;
}

function findGameMatch(matches, gameId) {
  let found = null;
  for (const m of matches) {
    if (gameIdForMatch(m) === gameId && (!found || m.match_number > found.match_number)) found = m;
  }
  return found;
}

function changedKeys(prev, next) {
  const a = prev && typeof prev === "object" ? prev : {};
  const b = next && typeof next === "object" ? next : {};
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((key) => JSON.stringify(a[key]) !== JSON.stringify(b[key]));
}

// Who won a match, as the winning alliance's teams (so it doesn't matter which
// colour they had), or the colour when TBA lists no teams. null if not decided.
function winningAlliance(match) {
  const red = match?.alliances?.red?.score ?? -1;
  const blue = match?.alliances?.blue?.score ?? -1;
  if (red < 0 || blue < 0) return null;
  // Level on points: decided by tiebreakers, and TBA names the winner. Keep in
  // sync with matchWinner in public/js/scoring.js.
  const tiebreak = match.winning_alliance === "red" || match.winning_alliance === "blue" ? match.winning_alliance : null;
  if (red === blue && !tiebreak) return null;
  const color = red === blue ? tiebreak : red > blue ? "red" : "blue";
  const teams = [...(match.alliances[color].team_keys || [])].sort();
  return teams.length ? teams.join(",") : color;
}

// Finals are best of three: once the same alliance has won Final 1 and Final 2,
// Final 3 is never played. Keep in sync with gamesNotNeeded in public/js/scoring.js.
function gamesNotNeeded(matches) {
  const f1 = winningAlliance(findGameMatch(matches, "f1"));
  const f2 = winningAlliance(findGameMatch(matches, "f2"));
  return new Set(f1 && f1 === f2 ? ["f3"] : []);
}

const hasResult = (match) => (match?.alliances?.red?.score ?? -1) >= 0 && (match?.alliances?.blue?.score ?? -1) >= 0;

// Event order: qualifications, then each playoff level, by set then match number.
// Practice matches aren't part of it. Keep in sync with previousMatchMap in
// public/js/scoring.js (test/bracket-map.test.js checks they agree).
const LEVEL_ORDER = { qm: 0, ef: 1, qf: 2, sf: 3, f: 4 };
function previousMatchMap(matches) {
  const ordered = (matches || [])
    .filter((m) => m && Object.prototype.hasOwnProperty.call(LEVEL_ORDER, m.comp_level))
    .sort((a, b) => LEVEL_ORDER[a.comp_level] - LEVEL_ORDER[b.comp_level] || (setNumberOf(a) ?? 0) - (setNumberOf(b) ?? 0) || (a.match_number ?? 0) - (b.match_number ?? 0));
  const previous = new Map();
  ordered.forEach((m, i) => previous.set(m.key, i ? ordered[i - 1] : null));
  return previous;
}

// Same rule as the client (public/js/ui.js isLocked). Closed once the match has
// been played or has started (TBA's actual_time), or is within the lock window of
// its (predicted) start time. A match with no time at all closes once the match
// before it has a result - it could start any minute. A global admin can override
// an unstarted match ("open" for one running late, "locked" to close one early).
function isClosed(match, now, override, previous) {
  if (hasResult(match)) return true;
  if (override === "locked") return true;
  if (match.actual_time) return true;
  if (override === "open") return false;
  const startSec = match.predicted_time || match.time;
  if (startSec) return now >= startSec * 1000 - LOCK_WINDOW_MS;
  return hasResult(previous);
}

const fail = (status, error, detail) => ({ ok: false, status, error, detail });

async function checkPredictionLocks(prevState, nextState, user, { getMatches, now = Date.now() }) {
  const own = (state, domain) => state[domain]?.[user.sub];
  const changes = [];

  for (const key of changedKeys(own(prevState, "predictionsByProfile"), own(nextState, "predictionsByProfile"))) {
    const m = MATCH_KEY_RE.exec(key);
    if (!m) return fail(400, "invalid_prediction_key", key);
    changes.push({ eventKey: m[1], matchKey: key, label: key });
  }
  for (const domain of ["bracketPicksByProfile", "bracketScoreByProfile"]) {
    for (const key of changedKeys(own(prevState, domain), own(nextState, domain))) {
      const m = BRACKET_KEY_RE.exec(key);
      if (!m) return fail(400, "invalid_bracket_key", key);
      changes.push({ eventKey: m[1], gameId: m[2], label: key, removed: !Object.prototype.hasOwnProperty.call(own(nextState, domain) || {}, key) });
    }
  }
  if (!changes.length) return { ok: true };

  const eventKeys = [...new Set(changes.map((c) => c.eventKey))];
  if (eventKeys.length > MAX_EVENTS_PER_WRITE) return fail(400, "too_many_events");

  const matchesByEvent = {};
  for (const eventKey of eventKeys) {
    try {
      matchesByEvent[eventKey] = await getMatches(eventKey);
    } catch (err) {
      // Fail closed: if we can't tell whether a match has locked, don't guess.
      return err.status === 404 ? fail(400, "unknown_event", eventKey) : fail(503, "lock_check_unavailable");
    }
  }

  const previousByEvent = Object.fromEntries(Object.entries(matchesByEvent).map(([key, matches]) => [key, previousMatchMap(matches)]));
  for (const change of changes) {
    const matches = matchesByEvent[change.eventKey];
    // A game that won't be played can't be picked (clearing an old pick is fine).
    if (change.gameId && !change.removed && gamesNotNeeded(matches).has(change.gameId)) return fail(403, "prediction_locked", change.label);
    const match = change.matchKey
      ? matches.find((m) => m.key === change.matchKey)
      : findGameMatch(matches, change.gameId);
    // A bracket game that isn't in TBA yet can't have started.
    if (!match) {
      if (change.matchKey) return fail(400, "unknown_match", change.matchKey);
      continue;
    }
    const override = prevState.adminByEvent?.[change.eventKey]?.locks?.[match.key];
    if (isClosed(match, now, override, previousByEvent[change.eventKey].get(match.key))) return fail(403, "prediction_locked", change.label);
  }
  return { ok: true };
}

module.exports = { checkPredictionLocks, isClosed, previousMatchMap, hasResult, gamesNotNeeded, winningAlliance, gameIdForMatch, findGameMatch, LOCK_WINDOW_MS, MATCH_KEY_RE, BRACKET_KEY_RE };
