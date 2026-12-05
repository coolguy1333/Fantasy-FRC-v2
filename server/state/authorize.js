const config = require("../config");
const { normalizeEmail } = require("../emails");

// Profile IDs are the Google account's `sub` claim - one profile per signed-in
// user, so "own profile" checks are just `key === user.sub`.

function isGlobalAdmin(state, user) {
  if (!user) return false;
  const ids = Array.isArray(state.globalAdminIds) ? state.globalAdminIds : [];
  if (config.bootstrapAdminIds.includes(user.sub) || ids.includes(user.sub)) return true;
  if (!user.email) return false;
  const email = normalizeEmail(user.email);
  const emails = Array.isArray(state.globalAdminEmails) ? state.globalAdminEmails : [];
  return config.bootstrapAdminEmails.includes(email) || emails.some((e) => normalizeEmail(e) === email);
}

function teamsAdministeredBy(state, user) {
  if (!user) return [];
  const teamAdmins = state.teamAdmins || {};
  return Object.keys(teamAdmins).filter((teamId) => {
    const admins = teamAdmins[teamId];
    return Array.isArray(admins) && admins.includes(user.sub);
  });
}

function diffKeys(prevDomain, nextDomain) {
  const a = prevDomain || {};
  const b = nextDomain || {};
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const changed = [];
  for (const key of keys) {
    if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) changed.push(key);
  }
  return changed;
}

const OWN_PROFILE_DOMAINS = [
  "profiles",
  "predictionsByProfile",
  "eventSummaries",
  "bracketPicksByProfile",
  "bracketScoreByProfile",
  "profileSetupDone"
];

// "groups" holds the team's own record (name, createdAt); a brand-new team's
// row lives here, its admin list in teamAdmins, and its join code in
// teamInviteCodes - all three domains change together when a team is created.
const TEAM_RECORD_DOMAINS = ["groups", "teamAdmins", "teamInviteCodes"];

function arraysEqual(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
}

// A key is a legitimate new-team creation only if it didn't exist in any of
// the three team-record domains before this write, the write adds the team's
// record in groups (that's what the team limit counts), and the writer is
// making themself the team's sole admin (not adding themself to an existing
// team, and not pre-loading other admins).
function isNewTeamCreation(prevState, nextState, teamId, user) {
  const alreadyExisted = TEAM_RECORD_DOMAINS.some((domain) => Object.prototype.hasOwnProperty.call(prevState[domain] || {}, teamId));
  if (alreadyExisted) return false;
  if (!Object.prototype.hasOwnProperty.call(nextState.groups || {}, teamId)) return false;
  return arraysEqual(nextState.teamAdmins?.[teamId], [user.sub]);
}

// A team admin may promote only people who are already on the team, so nobody
// is made an admin of a team they never joined.
function addedNonMember(prevState, nextState, teamId) {
  const before = Array.isArray(prevState.teamAdmins?.[teamId]) ? prevState.teamAdmins[teamId] : [];
  const after = Array.isArray(nextState.teamAdmins?.[teamId]) ? nextState.teamAdmins[teamId] : [];
  const members = prevState.profileTeams || {};
  return after.find((sub) => !before.includes(sub) && members[sub] !== teamId);
}

const GLOBAL_ONLY_DOMAINS = ["globalAdminIds", "globalAdminEmails", "pointAdjustments", "adminByEvent", "showAllEventsInCatalog", "announcement", "siteSettings"];

function checkAuthorization(prevState, nextState, user) {
  if (!user) return { ok: false, error: "authentication_required" };
  if (isGlobalAdmin(prevState, user)) return { ok: true };

  const adminTeams = teamsAdministeredBy(prevState, user);

  for (const domain of OWN_PROFILE_DOMAINS) {
    const changed = diffKeys(prevState[domain], nextState[domain]);
    const illegal = changed.filter((key) => key !== user.sub);
    if (illegal.length) return { ok: false, error: `${domain}:${illegal[0]}:not_own_profile` };
  }

  // Collect every teamId being newly created in this write, from the
  // teamAdmins domain (the domain that actually carries admin membership).
  const teamAdminsChanged = diffKeys(prevState.teamAdmins, nextState.teamAdmins);
  const newTeamIds = new Set(teamAdminsChanged.filter((teamId) => isNewTeamCreation(prevState, nextState, teamId, user)));
  if (newTeamIds.size > 1) return { ok: false, error: "teamAdmins:only_one_new_team_per_write" };

  for (const domain of TEAM_RECORD_DOMAINS) {
    const changed = diffKeys(prevState[domain], nextState[domain]);
    for (const key of changed) {
      if (newTeamIds.has(key)) continue; // legitimate team creation, already validated above
      if (!adminTeams.includes(key)) return { ok: false, error: `${domain}:${key}:not_team_admin` };
      if (domain === "teamAdmins" && addedNonMember(prevState, nextState, key) !== undefined) {
        return { ok: false, error: `teamAdmins:${key}:not_a_member` };
      }
    }
  }

  // profileTeams: a person may leave their team, or land on a team they run (the one they
  // just created). Joining someone else's team needs its code, which the server checks in
  // POST /api/teams/join - so it can't be done by writing the document. Nobody may set
  // anyone else's membership, except that a team admin may remove a member of their team.
  const profileTeamsChanged = diffKeys(prevState.profileTeams, nextState.profileTeams);
  const illegalMembership = profileTeamsChanged.filter((key) => {
    const removed = !Object.prototype.hasOwnProperty.call(nextState.profileTeams || {}, key);
    if (key === user.sub) return !(removed || adminTeams.includes(nextState.profileTeams[key]) || newTeamIds.has(nextState.profileTeams[key]));
    return !(removed && adminTeams.includes((prevState.profileTeams || {})[key]));
  });
  if (illegalMembership.length) {
    const key = illegalMembership[0];
    return { ok: false, error: key === user.sub ? `profileTeams:${key}:join_requires_code` : `profileTeams:${key}:not_own_profile` };
  }

  // Feedback is append-only, and only for one's own new entry per write.
  const prevFeedback = Array.isArray(prevState.feedback) ? prevState.feedback : [];
  const nextFeedback = Array.isArray(nextState.feedback) ? nextState.feedback : [];
  if (nextFeedback.length !== prevFeedback.length) {
    if (nextFeedback.length !== prevFeedback.length + 1) return { ok: false, error: "feedback:bulk_change_not_allowed" };
    const added = nextFeedback[nextFeedback.length - 1];
    if (!added || added.profileId !== user.sub) return { ok: false, error: "feedback:must_be_own_entry" };
    for (let i = 0; i < prevFeedback.length; i += 1) {
      if (JSON.stringify(prevFeedback[i]) !== JSON.stringify(nextFeedback[i])) {
        return { ok: false, error: "feedback:existing_entries_immutable" };
      }
    }
  } else if (JSON.stringify(prevFeedback) !== JSON.stringify(nextFeedback)) {
    return { ok: false, error: "feedback:edits_not_allowed" };
  }

  for (const domain of GLOBAL_ONLY_DOMAINS) {
    const changed = diffKeys(prevState[domain], nextState[domain]);
    if (changed.length) return { ok: false, error: `${domain}:global_admin_required` };
  }

  return { ok: true };
}

module.exports = { isGlobalAdmin, teamsAdministeredBy, checkAuthorization };
