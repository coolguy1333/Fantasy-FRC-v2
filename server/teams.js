// Team codes and team creation rules, enforced on the server.
//
// A code is the secret that lets someone join a team, so it is always made here:
// a player can't pick one (which would also tell them whether a code is already
// taken), and a clash is reported as a generic error, never "that code exists".
const crypto = require("crypto");

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I to misread
const CODE_LENGTH = 5;
const MAX_TEAMS_PER_USER = 3;

function generateCode(existingCodes) {
  const taken = new Set(Object.values(existingCodes || {}).map((c) => String(c).toUpperCase()));
  for (let attempt = 0; attempt < 100; attempt += 1) {
    let code = "";
    for (let i = 0; i < CODE_LENGTH; i += 1) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!taken.has(code)) return code;
  }
  throw new Error("could_not_generate_team_code");
}

// Teams this person made. Teams from before createdBy existed count if they run them.
function teamsCreatedBy(state, sub) {
  return Object.entries(state.groups || {}).filter(([teamId, team]) =>
    team?.createdBy ? team.createdBy === sub : Array.isArray(state.teamAdmins?.[teamId]) && state.teamAdmins[teamId].includes(sub)
  ).length;
}

const newTeamIds = (prev, next) => Object.keys(next.groups || {}).filter((id) => !Object.prototype.hasOwnProperty.call(prev.groups || {}, id));

// Applied to every document write. New teams are stamped with who made them; a
// player may make at most MAX_TEAMS_PER_USER; and any team code a player's write
// adds or changes is replaced with a fresh one made here.
// A player's write can't change who made an existing team (the team limit counts by it).
function keepCreatedBy(prev, next) {
  let groups = null;
  for (const [id, team] of Object.entries(next.groups || {})) {
    const before = prev.groups?.[id];
    if (!before || typeof before !== "object" || !team || typeof team !== "object" || team.createdBy === before.createdBy) continue;
    const kept = { ...team };
    if (before.createdBy === undefined) delete kept.createdBy;
    else kept.createdBy = before.createdBy;
    (groups ||= { ...next.groups })[id] = kept;
  }
  return groups ? { ...next, groups } : next;
}

function applyTeamRules(prev, incoming, user, { admin }) {
  const next = admin ? incoming : keepCreatedBy(prev, incoming);
  const created = newTeamIds(prev, next);
  if (!created.length && !Object.keys(next.teamInviteCodes || {}).some((id) => next.teamInviteCodes[id] !== prev.teamInviteCodes?.[id])) return { ok: true, state: next };
  const out = { ...next, groups: { ...next.groups }, teamInviteCodes: { ...next.teamInviteCodes } };
  if (!admin && created.length && teamsCreatedBy(prev, user.sub) + created.length > MAX_TEAMS_PER_USER) return { ok: false, error: "team_limit_reached" };
  for (const id of created) {
    if (out.groups[id] && typeof out.groups[id] === "object") out.groups[id] = { ...out.groups[id], createdBy: admin ? out.groups[id].createdBy || user.sub : user.sub };
  }
  if (!admin) {
    for (const id of Object.keys(out.teamInviteCodes)) {
      if (out.teamInviteCodes[id] === prev.teamInviteCodes?.[id]) continue;
      const others = { ...prev.teamInviteCodes, ...out.teamInviteCodes };
      delete others[id];
      out.teamInviteCodes[id] = generateCode(others);
    }
    // A brand-new team always gets a code, even if the write didn't include one.
    for (const id of created) if (!out.teamInviteCodes[id]) out.teamInviteCodes[id] = generateCode(out.teamInviteCodes);
  }
  return { ok: true, state: out };
}

module.exports = { generateCode, teamsCreatedBy, applyTeamRules, MAX_TEAMS_PER_USER };
