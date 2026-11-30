// Strict shapes and size limits for what a write adds or changes.
//
// Only entries a write actually adds or changes are checked (for players' pick maps,
// only the picks that changed), so everything already stored keeps loading and
// saving exactly as it is. Changed entries keep only their known fields (unknown
// ones are dropped) and must have the right types. An entry - or the whole
// document - that is already over its size cap may still change, as long as it
// doesn't get bigger.
const { MATCH_KEY_RE, BRACKET_KEY_RE } = require("./locks");

const MAX_ENTRY_BYTES = 200 * 1024; // one domain entry, e.g. one player's picks
const MAX_STATE_BYTES = 16 * 1024 * 1024; // the whole document
const MAX_KEY_LENGTH = 128;
const MAX_NAME = 100;
const MAX_LIST = 200;

const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const bytes = (value) => (value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value)));

class ShapeError extends Error {
  constructor(detail) {
    super("invalid_payload");
    this.status = 400;
    this.detail = detail;
  }
}
const fail = (detail) => {
  throw new ShapeError(detail);
};

const text = (value, max, what) => {
  if (typeof value !== "string" || value.length > max) fail(what);
  return value;
};
const optionalText = (value, max, what) => (value === undefined ? undefined : text(value, max, what));
const scoreValue = (value, what) => {
  if (value === null) return null;
  if (!Number.isInteger(value) || value < 0 || value > 999) fail(what);
  return value;
};
// Keep only defined fields.
const compact = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

// One pick: only { winner, score }.
function prediction(value, key) {
  if (!MATCH_KEY_RE.test(key)) fail(`prediction_key:${key.slice(0, 40)}`);
  if (!isPlainObject(value)) fail(`prediction:${key}`);
  const out = {};
  if (value.winner !== undefined && value.winner !== null) {
    if (value.winner !== "red" && value.winner !== "blue") fail(`prediction_winner:${key}`);
    out.winner = value.winner;
  }
  if (value.score !== undefined) out.score = scoreValue(value.score, `prediction_score:${key}`);
  if (!out.winner && typeof out.score !== "number") fail(`prediction_empty:${key}`);
  return out;
}

function bracketPick(value, key) {
  if (!BRACKET_KEY_RE.test(key)) fail(`bracket_key:${key.slice(0, 40)}`);
  if (value !== "red" && value !== "blue") fail(`bracket_pick:${key}`);
  return value;
}

function bracketScore(value, key) {
  if (!BRACKET_KEY_RE.test(key)) fail(`bracket_key:${key.slice(0, 40)}`);
  return scoreValue(value, `bracket_score:${key}`);
}

function stringList(value, what, maxItem = MAX_KEY_LENGTH) {
  if (!Array.isArray(value) || value.length > MAX_LIST) fail(what);
  value.forEach((item) => text(item, maxItem, what));
  return value;
}

// How each domain's entries must look. `inner` = the entry is a map whose own
// entries are checked one by one (only those that changed).
const ENTRY_RULES = {
  profiles: (v, key) => {
    if (!isPlainObject(v)) fail(`profile:${key}`);
    return compact({ name: optionalText(v.name, MAX_NAME, `profile_name:${key}`), teamNumber: optionalText(v.teamNumber, 20, `profile_team_number:${key}`) });
  },
  predictionsByProfile: { inner: prediction },
  bracketPicksByProfile: { inner: bracketPick },
  bracketScoreByProfile: { inner: bracketScore },
  // Reserved: nothing writes per-player summaries yet, so an entry has no fields.
  eventSummaries: (v, key) => {
    if (!isPlainObject(v)) fail(`event_summary:${key}`);
    return {};
  },
  profileSetupDone: (v, key) => {
    if (typeof v !== "boolean") fail(`profile_setup_done:${key}`);
    return v;
  },
  groups: (v, key) => {
    if (!isPlainObject(v)) fail(`team:${key}`);
    const name = text(v.name, MAX_NAME, `team_name:${key}`);
    if (!name.trim()) fail(`team_name:${key}`);
    if (v.createdAt !== undefined && !Number.isFinite(v.createdAt)) fail(`team_created_at:${key}`);
    return compact({ name, createdAt: v.createdAt, createdBy: optionalText(v.createdBy, MAX_KEY_LENGTH, `team_created_by:${key}`) });
  },
  teamAdmins: (v, key) => stringList(v, `team_admins:${key}`),
  teamInviteCodes: (v, key) => {
    if (typeof v !== "string" || !/^[A-Z0-9]{5}$/.test(v)) fail(`team_code:${key}`);
    return v;
  },
  profileTeams: (v, key) => text(v, MAX_KEY_LENGTH, `profile_team:${key}`),
  pointAdjustments: (v, key) => {
    if (typeof v === "number") return Number.isFinite(v) ? v : fail(`point_adjustment:${key}`); // legacy: every event
    if (!isPlainObject(v)) fail(`point_adjustment:${key}`);
    const out = {};
    for (const [eventKey, adj] of Object.entries(v)) {
      if (eventKey.length > MAX_KEY_LENGTH || !isPlainObject(adj) || typeof adj.points !== "number" || !Number.isFinite(adj.points)) fail(`point_adjustment:${key}`);
      out[eventKey] = compact({ points: adj.points, reason: optionalText(adj.reason, 200, `point_adjustment_reason:${key}`) });
    }
    return out;
  },
  adminByEvent: (v, key) => {
    if (!isPlainObject(v)) fail(`admin_event:${key}`);
    const locks = {};
    for (const [matchKey, mode] of Object.entries(v.locks || {})) {
      if (!MATCH_KEY_RE.test(matchKey) || (mode !== "open" && mode !== "locked")) fail(`admin_lock:${matchKey.slice(0, 40)}`);
      locks[matchKey] = mode;
    }
    return { locks };
  }
};
const LIST_RULES = {
  globalAdminIds: (v) => stringList(v, "global_admin_ids"),
  globalAdminEmails: (v) => stringList(v, "global_admin_emails", 320)
};

function cleanEntry(domain, key, before, after) {
  const rule = ENTRY_RULES[domain];
  if (key.length > MAX_KEY_LENGTH) fail(`${domain}_key_too_long`);
  if (typeof rule === "function") return rule(after, key);
  // A map of picks: check only the picks that are new or changed.
  if (!isPlainObject(after)) fail(`${domain}:${key}`);
  const old = isPlainObject(before) ? before : {};
  const out = {};
  for (const [inner, value] of Object.entries(after)) {
    out[inner] = has(old, inner) && same(old[inner], value) ? value : rule.inner(value, inner);
  }
  return out;
}

// Returns `next` with every new or changed entry cleaned, or throws ShapeError.
function cleanChanges(prev, next) {
  const out = { ...next };
  for (const domain of Object.keys(ENTRY_RULES)) {
    const a = prev[domain] || {};
    const b = next[domain] || {};
    let cleaned = null;
    for (const key of Object.keys(b)) {
      if (has(a, key) && same(a[key], b[key])) continue;
      const value = cleanEntry(domain, key, a[key], b[key]);
      const size = bytes(value);
      if (size > MAX_ENTRY_BYTES && size > bytes(a[key])) fail(`entry_too_large:${domain}`);
      (cleaned ||= { ...b })[key] = value;
    }
    if (cleaned) out[domain] = cleaned;
  }
  for (const [domain, rule] of Object.entries(LIST_RULES)) {
    if (!same(prev[domain], next[domain])) out[domain] = rule(next[domain]);
  }
  return out;
}

// The whole document may grow up to MAX_STATE_BYTES; past that, only shrink.
function checkStateSize(prev, next) {
  const size = bytes(next);
  if (size > MAX_STATE_BYTES && size > bytes(prev)) fail("state_too_large");
}

module.exports = { cleanChanges, checkStateSize, ShapeError, MAX_ENTRY_BYTES, MAX_STATE_BYTES };
