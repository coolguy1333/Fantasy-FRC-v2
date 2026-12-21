const crypto = require("crypto");
const express = require("express");
const config = require("./config");
const { db, readState, peekState, writeState, changesSince } = require("./db");
const { normalizeState, validateState, MAX_NAME, MAX_CONTACT, MAX_MESSAGE, MAX_FEEDBACK } = require("./state/schema");
const { checkAuthorization, isGlobalAdmin } = require("./state/authorize");
const { redactForNonAdmin, redactPatchForNonAdmin, restoreAdminOnlyDomains } = require("./state/redact");
const { applyPatch, diffState, withoutDeep } = require("./state/patch");
const { cleanChanges, checkStateSize } = require("./state/shape");
const { createVisibility, redactPicks, redactPickPatch, restoreHiddenPicks, patchTouchesOthersPicks } = require("./state/visibility");
const { applyTeamRules, generateCode, teamsCreatedBy, MAX_TEAMS_PER_USER } = require("./teams");
const { checkPredictionLocks } = require("./state/locks");
const { verifyGoogleIdToken, requireAuth } = require("./auth");
const { createSession, lookupSession, deleteSession, readSessionId, setSessionCookie, clearSessionCookie, listAccounts, deleteSessionsFor } = require("./sessions");
const { claimAvailable, checkSetupCode } = require("./setup");
const { limiters, requireSameOrigin } = require("./security");
const { fetchTba, tbaProxyHandler, EVENT_KEY_RE, YEAR_RE } = require("./tba");

const router = express.Router();
const auth = requireAuth();

// Bodies are parsed per route, after auth where there is any, so an anonymous
// caller can never make us buffer a large payload. The state document holds
// everyone's predictions, so it legitimately grows with the number of players.
const smallJson = express.json({ limit: "16kb" });
// A player's write is a few picks; only a site admin restoring a backup sends
// the whole document. So players get a small body limit, admins a large one.
const adminStateJson = express.json({ limit: "8mb" });
const playerStateJson = express.json({ limit: "256kb" });
const stateJson = (req, res, next) => (isGlobalAdmin(peekState().state, req.authUser) ? adminStateJson : playerStateJson)(req, res, next);
const MAX_FEEDBACK_PER_USER = 50;
const MAX_FEEDBACK_BYTES = 2 * 1024 * 1024;

router.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-App-Build", config.buildId);
  next();
});

// Google proves who someone is once; from then on the session cookie does.
router.post("/auth/verify", limiters.auth, requireSameOrigin, smallJson, async (req, res) => {
  const idToken = String(req.body?.idToken || "").trim();
  if (!idToken) return res.status(400).json({ error: "missing_id_token" });
  try {
    const user = await verifyGoogleIdToken(idToken);
    const { state } = peekState();
    setSessionCookie(req, res, createSession(user));
    res.json({ ok: true, user, isGlobalAdmin: isGlobalAdmin(state, user) });
  } catch (err) {
    const message = String(err.message || "token_verification_failed");
    res.status(message === "google_client_id_not_configured" ? 500 : 401).json({ error: message });
  }
});

// Who is signed in right now? Answers 200 with user: null rather than 401, so
// a signed-out visitor doesn't get an error in their console on every page load.
router.get("/auth/session", limiters.read, (req, res) => {
  const id = readSessionId(req);
  const session = lookupSession(id);
  if (!session) return res.json({ user: null, isGlobalAdmin: false });
  if (session.renewed) setSessionCookie(req, res, id);
  res.json({ user: session.user, isGlobalAdmin: isGlobalAdmin(peekState().state, session.user) });
});

router.post("/auth/logout", limiters.auth, requireSameOrigin, (req, res) => {
  deleteSession(readSessionId(req));
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

router.get("/runtime-config", (_req, res) => {
  const { state } = peekState();
  res.json({
    appVersion: config.appVersion,
    build: config.buildId,
    googleClientId: config.googleClientId,
    authConfigured: Boolean(config.googleClientId),
    tbaConfigured: Boolean(config.tbaApiKey),
    // Shown to everyone, guests included, so it lives here rather than only in the synced document.
    announcement: state.announcement?.text || "",
    // The event everyone starts on until they choose their own.
    featuredEvent: state.siteSettings?.featuredEvent || "",
    // True until someone is made an admin from inside the app: the setup code still works.
    adminClaimAvailable: claimAvailable(state)
  });
});

// Liveness check for monitoring / the host's health probe - must stay
// unauthenticated (docs/API.md documents it that way) and cheap, since a
// probe hits it repeatedly with no credentials.
const healthStmt = db.prepare("SELECT 1");
router.get("/health", limiters.read, (_req, res) => {
  try {
    healthStmt.get();
    res.json({ ok: true });
  } catch (err) {
    console.error("Health check: database unavailable:", err.message);
    res.status(503).json({ ok: false, error: "database_unavailable" });
  }
});

const getMatches = (eventKey) => fetchTba(`/event/${eventKey}/matches`);
const visibility = createVisibility({ getMatches });

// Polls send the version they have: { unchanged } when it's still current. With
// delta=1 the answer is just what changed since then ({ patch }), unless that
// version is too old or the caller's role changed - then the whole document.
// Other players' picks on matches that haven't locked are left out (see
// state/visibility.js); `locks` is the caller's lock stamp, so picks that became
// visible since are sent too. v=2 = the client understands nested ("deep") changes.
router.get("/state", limiters.read, auth, async (req, res, next) => {
  try {
    const { state, updatedAt } = peekState();
    const since = req.query.since === undefined ? null : Number(req.query.since);
    const admin = isGlobalAdmin(state, req.authUser);
    const view = admin ? null : await visibility.view(state, updatedAt);
    const stampKnown = typeof req.query.locks === "string";
    if (since === updatedAt && (admin || !stampKnown || req.query.locks === view.stamp)) return res.json({ unchanged: true, updatedAt, lockStamp: view?.stamp });
    const sameRole = req.query.admin === undefined || (req.query.admin === "1") === admin;
    const deepOk = req.query.v === "2";
    if (since !== null && req.query.delta === "1" && sameRole) {
      let patch = changesSince(since);
      const previouslyClosed = !admin && stampKnown ? visibility.visibleAt(req.query.locks) : null;
      if (patch && !admin && stampKnown && !previouslyClosed) patch = null; // stamp we no longer know: start over
      if (patch) {
        if (!admin) patch = redactPickPatch(redactPatchForNonAdmin(patch, state, req.authUser), state, req.authUser.sub, view.closed, previouslyClosed);
        if (!deepOk) patch = withoutDeep(patch, admin ? state : redactPicks(state, req.authUser.sub, view.closed));
        return res.json({ patch, since, updatedAt, isGlobalAdmin: admin, lockStamp: view?.stamp });
      }
    }
    const payload = admin ? state : redactPicks(redactForNonAdmin(state, req.authUser), req.authUser.sub, view.closed);
    res.json({ payload, updatedAt, isGlobalAdmin: admin, lockStamp: view?.stamp });
  } catch (err) {
    next(err);
  }
});

// Every write carries the updatedAt it was based on. If someone else saved in
// between, it's refused with 409 so the client can catch up and re-apply its
// change - otherwise a stale copy either gets refused forever (non-admins) or
// silently overwrites other people's data (admins).
async function commitWrite(req, res, buildIncoming) {
  const baseUpdatedAt = req.body?.updatedAt;
  if (typeof baseUpdatedAt !== "number" || !Number.isFinite(baseUpdatedAt)) {
    return res.status(400).json({ error: "missing_updated_at" });
  }
  const current = readState();
  if (baseUpdatedAt !== current.updatedAt) return res.status(409).json({ error: "stale_state", updatedAt: current.updatedAt });

  const admin = isGlobalAdmin(current.state, req.authUser);
  let normalized;
  try {
    const incoming = normalizeState(buildIncoming(current.state));
    const restored = admin ? incoming : restoreHiddenPicks(current.state, restoreAdminOnlyDomains(current.state, incoming, req.authUser), req.authUser.sub);
    normalized = cleanChanges(current.state, restored);
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message, detail: err.detail });
    throw err;
  }
  const teams = applyTeamRules(current.state, normalized, req.authUser, { admin });
  if (!teams.ok) return res.status(403).json({ error: teams.error });
  normalized = teams.state;
  const validation = validateState(normalized);
  // A code clash is reported generically: an error must never confirm that a code exists.
  if (!validation.ok) return res.status(400).json(validation.error === "duplicate_team_code" ? { error: "invalid_payload" } : { error: "invalid_payload", detail: validation.error });
  const authz = checkAuthorization(current.state, normalized, req.authUser);
  if (!authz.ok) return res.status(403).json({ error: "forbidden_state_change", detail: authz.error });
  // Nothing actually changed: no new version, so nobody else has to catch up.
  if (!Object.keys(diffState(current.state, normalized)).length) return res.json({ ok: true, updatedAt: current.updatedAt });
  try {
    checkStateSize(current.state, normalized);
  } catch (err) {
    return res.status(413).json({ error: "state_too_large" });
  }

  if (!admin) {
    const locks = await checkPredictionLocks(current.state, normalized, req.authUser, { getMatches });
    if (!locks.ok) return res.status(locks.status).json({ error: locks.error, detail: locks.detail });
  }

  // The lock check awaited TBA, so someone else may have saved meanwhile.
  // Everything from here to the write is synchronous, so this can't race.
  const latest = peekState();
  if (latest.updatedAt !== current.updatedAt) return res.status(409).json({ error: "stale_state", updatedAt: latest.updatedAt });
  res.json({ ok: true, updatedAt: writeState(normalized, latest.updatedAt) });
}

// The whole document (admin restore, and tabs opened before PATCH existed). A
// domain the client didn't send keeps its stored value: a tab opened before an
// update added a domain must not wipe it (or be refused for "changing" it).
router.put("/state", limiters.write, auth, requireSameOrigin, stateJson, (req, res, next) => {
  commitWrite(req, res, (stored) => {
    const payload = req.body?.payload;
    return payload && typeof payload === "object" && !Array.isArray(payload) ? { ...stored, ...payload } : payload;
  }).catch(next);
});

// Just what changed (see server/state/patch.js) - what the app sends for every pick.
router.patch("/state", limiters.write, auth, requireSameOrigin, stateJson, (req, res, next) => {
  const patch = req.body?.patch;
  if (patch && typeof patch === "object" && !Array.isArray(patch) && !Object.keys(patch).length) {
    const { updatedAt } = peekState();
    if (req.body?.updatedAt === updatedAt) return res.json({ ok: true, updatedAt });
  }
  if (!isGlobalAdmin(peekState().state, req.authUser) && patchTouchesOthersPicks(patch, req.authUser.sub)) {
    return res.status(403).json({ error: "forbidden_state_change", detail: "not_own_profile" });
  }
  commitWrite(req, res, (stored) => applyPatch(stored, patch)).catch(next);
});

// Feedback is appended server-side (never through the generic state write) so
// it can stay invisible to everyone but global admins.
router.post("/feedback", limiters.write, auth, requireSameOrigin, smallJson, (req, res) => {
  // Limits are in bytes as well as characters, so multi-byte text can't make an entry several times larger.
  const clean = (value, max) => {
    let text = String(value ?? "").trim().slice(0, max);
    while (Buffer.byteLength(text) > max * 2) text = text.slice(0, Math.floor(text.length * 0.9));
    return text;
  };
  const message = clean(req.body?.message, MAX_MESSAGE);
  if (!message) return res.status(400).json({ error: "message_required" });

  const current = readState();
  const feedback = current.state.feedback;
  if (feedback.length >= MAX_FEEDBACK) return res.status(503).json({ error: "feedback_full" });
  if (feedback.filter((f) => f.profileId === req.authUser.sub).length >= MAX_FEEDBACK_PER_USER) {
    return res.status(429).json({ error: "feedback_limit_reached" });
  }
  feedback.push({
    profileId: req.authUser.sub,
    name: clean(req.body?.name, MAX_NAME),
    contact: clean(req.body?.contact, MAX_CONTACT),
    message,
    at: Date.now()
  });
  // Feedback must never fill the shared document so that players can't save picks.
  if (Buffer.byteLength(JSON.stringify(feedback)) > MAX_FEEDBACK_BYTES) return res.status(503).json({ error: "feedback_full" });
  writeState(current.state, current.updatedAt);
  res.json({ ok: true });
});

const CODE_RE = /^[A-Z0-9]{5}$/;

function findTeamByCode(state, raw) {
  const code = String(raw || "").trim().toUpperCase();
  if (!CODE_RE.test(code)) return null;
  const teamId = Object.keys(state.teamInviteCodes).find((id) => String(state.teamInviteCodes[id]).toUpperCase() === code && state.groups[id]);
  return teamId ? { teamId, name: state.groups[teamId].name || teamId } : null;
}

// Team codes are secrets: they are never sent to people who aren't on the team,
// and joining goes through here, where the server checks the code itself.
router.post("/teams/preview", limiters.code, auth, limiters.codeAccount, requireSameOrigin, smallJson, (req, res) => {
  const team = findTeamByCode(peekState().state, req.body?.code);
  if (!team) return res.status(404).json({ error: "invalid_code" });
  res.json({ ok: true, ...team });
});

router.post("/teams/join", limiters.code, auth, limiters.codeAccount, requireSameOrigin, smallJson, (req, res) => {
  const current = readState();
  const team = findTeamByCode(current.state, req.body?.code);
  if (!team) return res.status(404).json({ error: "invalid_code" });
  const sub = req.authUser.sub;
  current.state.profileTeams[sub] = team.teamId;
  dropAdminRolesExcept(current.state, sub, team.teamId);
  res.json({ ok: true, ...team, updatedAt: writeState(current.state, current.updatedAt) });
});

// You run the team you're on, not one you've left.
function dropAdminRolesExcept(state, sub, keepTeamId) {
  for (const [teamId, admins] of Object.entries(state.teamAdmins)) {
    if (teamId !== keepTeamId && Array.isArray(admins) && admins.includes(sub)) state.teamAdmins[teamId] = admins.filter((id) => id !== sub);
  }
}

// Create a team. Its code is made here (see server/teams.js), and a player can
// make at most MAX_TEAMS_PER_USER. The creator runs it and joins it - a site
// admin can pass join: false to make a team for others.
router.post("/teams", limiters.write, auth, requireSameOrigin, smallJson, (req, res) => {
  const name = String(req.body?.name ?? "").trim();
  if (!name || name.length > MAX_NAME) return res.status(400).json({ error: "invalid_team_name" });
  const current = readState();
  const { state } = current;
  const sub = req.authUser.sub;
  const admin = isGlobalAdmin(state, req.authUser);
  if (!admin && teamsCreatedBy(state, sub) >= MAX_TEAMS_PER_USER) return res.status(403).json({ error: "team_limit_reached" });
  const join = admin ? req.body?.join !== false : true;
  const teamId = `team_${Date.now().toString(36)}${crypto.randomBytes(3).toString("hex")}`;
  const code = generateCode(state.teamInviteCodes);
  state.groups[teamId] = { name, createdAt: Date.now(), createdBy: sub };
  state.teamInviteCodes[teamId] = code;
  state.teamAdmins[teamId] = join ? [sub] : [];
  if (join) {
    dropAdminRolesExcept(state, sub, teamId);
    state.profileTeams[sub] = teamId;
  }
  try {
    checkStateSize(current.state, state);
  } catch {
    return res.status(413).json({ error: "state_too_large" });
  }
  res.json({ ok: true, teamId, name, code, updatedAt: writeState(state, current.updatedAt) });
});

// A new invite code for a team (its admins, or a site admin). The old one stops working.
router.post("/teams/:teamId/code", limiters.code, auth, requireSameOrigin, (req, res) => {
  const current = readState();
  const { state } = current;
  const { teamId } = req.params;
  if (!Object.prototype.hasOwnProperty.call(state.groups, teamId)) return res.status(404).json({ error: "not_found" });
  const runsIt = Array.isArray(state.teamAdmins[teamId]) && state.teamAdmins[teamId].includes(req.authUser.sub);
  if (!runsIt && !isGlobalAdmin(state, req.authUser)) return res.status(403).json({ error: "not_team_admin" });
  const others = { ...state.teamInviteCodes };
  delete others[teamId];
  const code = generateCode(others);
  state.teamInviteCodes[teamId] = code;
  res.json({ ok: true, code, updatedAt: writeState(state, current.updatedAt) });
});

// ---------------------------------------------------------------- admin

function requireGlobalAdmin(req, res, next) {
  if (isGlobalAdmin(peekState().state, req.authUser)) return next();
  res.status(403).json({ error: "global_admin_required" });
}

// Become a global admin with the setup code from the server log (see server/setup.js).
router.post("/admin/claim", limiters.code, auth, limiters.codeAccount, requireSameOrigin, smallJson, (req, res) => {
  const current = readState();
  if (!claimAvailable(current.state)) return res.status(409).json({ error: "already_claimed" });
  if (!checkSetupCode(req.body?.code)) return res.status(403).json({ error: "invalid_code" });
  if (!current.state.globalAdminIds.includes(req.authUser.sub)) current.state.globalAdminIds.push(req.authUser.sub);
  res.json({ ok: true, updatedAt: writeState(current.state, current.updatedAt) });
});

// Who has signed in: emails aren't part of the shared document, so admins get them here.
router.get("/admin/accounts", limiters.read, auth, requireGlobalAdmin, (_req, res) => {
  res.json({ accounts: listAccounts() });
});

// Sign someone out on every device (e.g. after removing them).
router.post("/admin/revoke-sessions", limiters.write, auth, requireSameOrigin, requireGlobalAdmin, smallJson, (req, res) => {
  const sub = String(req.body?.sub || "");
  if (!sub) return res.status(400).json({ error: "missing_sub" });
  res.json({ ok: true, revoked: deleteSessionsFor(sub) });
});

function validateParam(re, param, errorName) {
  return (req, res, next) => (re.test(req.params[param]) ? next() : res.status(400).json({ error: errorName }));
}

router.get(
  "/tba/events/:year/simple",
  limiters.tba,
  validateParam(YEAR_RE, "year", "invalid_year"),
  tbaProxyHandler((p) => `/events/${p.year}/simple`)
);

router.get(
  "/tba/event/:eventKey/matches",
  limiters.tba,
  validateParam(EVENT_KEY_RE, "eventKey", "invalid_event_key"),
  tbaProxyHandler((p) => `/event/${p.eventKey.toLowerCase()}/matches`)
);

router.get(
  "/tba/event/:eventKey/teams/simple",
  limiters.tba,
  validateParam(EVENT_KEY_RE, "eventKey", "invalid_event_key"),
  tbaProxyHandler((p) => `/event/${p.eventKey.toLowerCase()}/teams/simple`)
);

router.get(
  "/tba/event/:eventKey/alliances",
  limiters.tba,
  validateParam(EVENT_KEY_RE, "eventKey", "invalid_event_key"),
  tbaProxyHandler((p) => `/event/${p.eventKey.toLowerCase()}/alliances`)
);

router.use((_req, res) => res.status(404).json({ error: "not_found" }));

module.exports = router;
