import {
  STREAK_THRESHOLD,
  STREAK_BONUS,
  SCORE_FULL_POINT_MARGIN,
  SCORE_HALF_POINT_MARGIN,
  BRACKET_GAMES,
  BRACKET_POINTS_BY_GAME
} from "./constants.js";

const round1 = (n) => Math.round(n * 10) / 10;

// Bracket picks/score guesses are stored per event as "<eventKey>:<gameId>", so
// picks made at one event can never be scored against another event's bracket.
export const bracketKey = (eventKey, gameId) => `${eventKey}:${gameId}`;

export function bracketEntriesForEvent(entries = {}, eventKey) {
  const out = {};
  if (!eventKey) return out;
  const prefix = `${eventKey}:`;
  for (const [key, value] of Object.entries(entries || {})) {
    if (key.startsWith(prefix)) out[key.slice(prefix.length)] = value;
  }
  return out;
}

export function matchWinner(match) {
  const red = match?.alliances?.red?.score ?? -1;
  const blue = match?.alliances?.blue?.score ?? -1;
  if (red < 0 || blue < 0) return null; // not yet played
  // A playoff game level on points is decided by tiebreakers; TBA then names the winner.
  if (red === blue) return match.winning_alliance === "red" || match.winning_alliance === "blue" ? match.winning_alliance : "tie";
  return red > blue ? "red" : "blue";
}

export const isPlayed = (match) => matchWinner(match) !== null;

function winnerScore(match, winner) {
  return winner === "red" ? match.alliances.red.score : match.alliances.blue.score;
}

function scoreGuessPoints(guess, actual) {
  const diff = Math.abs(guess - actual);
  if (diff <= SCORE_FULL_POINT_MARGIN) return 1;
  if (diff <= SCORE_HALF_POINT_MARGIN) return 0.5;
  return 0;
}

// Match picks count for qualification (and pre-2023 playoff) matches. A 2023+
// playoff game is picked in the bracket instead, so a match pick on it would
// count the same game twice.
export const isMatchPickable = (match) => match.comp_level !== "pm" && gameIdForMatch(match) === null;

// byMatch[matchKey] explains what each graded pick earned, so the UI can show
// "Correct, +1.5" on a finished match instead of leaving people to work it out.
export function scorePredictions(matches, predictionsByMatch = {}) {
  let points = 0;
  let correct = 0;
  let graded = 0;
  let currentStreak = 0;
  let longestStreak = 0;
  const byMatch = {};

  const played = matches
    .filter((m) => isMatchPickable(m) && matchWinner(m))
    .sort((a, b) => (a.actual_time || a.time || 0) - (b.actual_time || b.time || 0));

  for (const match of played) {
    const prediction = predictionsByMatch[match.key];
    if (!prediction || !prediction.winner) continue;
    graded += 1;
    const winner = matchWinner(match);
    const allianceCorrect = prediction.winner === winner;
    let earned = 0;
    let streakBonus = 0;
    let scorePoints = 0;

    if (allianceCorrect) {
      earned += 1;
      correct += 1;
      currentStreak += 1;
      if (currentStreak >= STREAK_THRESHOLD) streakBonus = STREAK_BONUS;
    } else {
      currentStreak = 0;
    }
    longestStreak = Math.max(longestStreak, currentStreak);

    if (typeof prediction.score === "number" && winner !== "tie") {
      scorePoints = scoreGuessPoints(prediction.score, winnerScore(match, winner));
    }

    const total = earned + streakBonus + scorePoints;
    points += total;
    byMatch[match.key] = { correct: allianceCorrect, points: round1(total), pickPoints: allianceCorrect ? 1 : 0, streakBonus, scorePoints };
  }

  const eventKeys = new Set(matches.filter(isMatchPickable).map((m) => m.key));
  const total = Object.entries(predictionsByMatch).filter(([key, p]) => eventKeys.has(key) && p?.winner).length;

  return {
    points: round1(points),
    correct,
    graded,
    total,
    accuracy: graded ? Math.round((correct / graded) * 1000) / 10 : null,
    currentStreak,
    longestStreak,
    byMatch
  };
}

// TBA numbers the double-elimination bracket (2023+) by *set*: every bracket game
// is comp_level "sf" with set_number 1-13 and match_number 1 (2 would be a
// replay), e.g. key 2023cmptx_sf5m1. Finals are set 1, match_number 1-3.
const SF_GAMES = { 1: "u1", 2: "u2", 3: "u3", 4: "u4", 5: "l1", 6: "l2", 7: "u5", 8: "u6", 9: "l3", 10: "l4", 11: "u7", 12: "l5", 13: "l6" };
const F_GAMES = { 1: "f1", 2: "f2", 3: "f3" };
const DOUBLE_ELIM_FIRST_YEAR = 2023;

export function setNumberOf(match) {
  if (Number.isInteger(match?.set_number)) return match.set_number;
  const m = /_(?:qm|ef|qf|sf|f)(\d+)m\d+$/.exec(match?.key || "");
  return m ? Number(m[1]) : null;
}

export function isDoubleElimEvent(match) {
  const year = Number(String(match?.key || "").slice(0, 4));
  return !year || year >= DOUBLE_ELIM_FIRST_YEAR;
}

// Maps a TBA playoff match to this app's bracket game id (u1..u7, l1..l6, f1..f3).
export function gameIdForMatch(match) {
  if (!match || !isDoubleElimEvent(match)) return null;
  if (match.comp_level === "sf") return SF_GAMES[setNumberOf(match)] || null;
  if (match.comp_level === "f") return F_GAMES[match.match_number] || null;
  return null;
}

// A replayed game reuses its set with a higher match_number; the replay counts.
export function findGameMatch(matches, gameId) {
  let found = null;
  for (const m of matches) {
    if (gameIdForMatch(m) === gameId && (!found || m.match_number > found.match_number)) found = m;
  }
  return found;
}

// The match played just before each one at its event: qualifications, then each
// playoff level, by set then match number (practice matches aren't in the chain).
// Mirrors previousMatchMap in server/state/locks.js.
const LEVEL_ORDER = { qm: 0, ef: 1, qf: 2, sf: 3, f: 4 };
export function previousMatchMap(matches) {
  const ordered = (matches || [])
    .filter((m) => m && Object.prototype.hasOwnProperty.call(LEVEL_ORDER, m.comp_level))
    .sort((a, b) => LEVEL_ORDER[a.comp_level] - LEVEL_ORDER[b.comp_level] || (setNumberOf(a) ?? 0) - (setNumberOf(b) ?? 0) || (a.match_number ?? 0) - (b.match_number ?? 0));
  const previous = new Map();
  ordered.forEach((m, i) => previous.set(m.key, i ? ordered[i - 1] : null));
  return previous;
}

export const hasPlayoffs = (matches) => matches.some((m) => gameIdForMatch(m) !== null);

// Who won a match, as the winning alliance's teams (so it doesn't matter which
// colour they had), or the colour when TBA lists no teams. null if not decided.
function winningAlliance(match) {
  const winner = matchWinner(match);
  if (!winner || winner === "tie") return null;
  const teams = [...(match.alliances[winner].team_keys || [])].sort();
  return teams.length ? teams.join(",") : winner;
}

// Finals are best of three: once the same alliance has won Final 1 and Final 2,
// Final 3 is never played - no pick, no points. Mirrors server/state/locks.js.
export function gamesNotNeeded(matches) {
  const f1 = winningAlliance(findGameMatch(matches, "f1"));
  const f2 = winningAlliance(findGameMatch(matches, "f2"));
  return new Set(f1 && f1 === f2 ? ["f3"] : []);
}

export function scoreBracket(matches, picksByGame = {}, scoresByGame = {}) {
  let points = 0;
  let correctPicks = 0;
  let gradedGames = 0;
  let pickedGraded = 0;
  const byGame = {};
  const notNeeded = gamesNotNeeded(matches);

  for (const { id: gameId } of BRACKET_GAMES) {
    if (notNeeded.has(gameId)) continue; // never played, never worth anything
    const match = findGameMatch(matches, gameId);
    if (!match) continue;
    const winner = matchWinner(match);
    if (!winner || winner === "tie") continue;
    let pickPoints = 0;
    let scorePoints = 0;
    const pick = picksByGame[gameId];
    gradedGames += 1;
    if (pick) pickedGraded += 1; // "X of Y finished" counts the games this player picked
    const correct = Boolean(pick) && pick === winner;
    if (correct) {
      pickPoints = BRACKET_POINTS_BY_GAME[gameId] || 1;
      correctPicks += 1;
    }
    const scoreGuess = scoresByGame[gameId];
    // Like match picks: a score guess only counts with a winner pick.
    if (pick && typeof scoreGuess === "number") scorePoints = scoreGuessPoints(scoreGuess, winnerScore(match, winner));
    points += pickPoints + scorePoints;
    byGame[gameId] = { correct, picked: Boolean(pick), points: round1(pickPoints + scorePoints), pickPoints, scorePoints, streakBonus: 0 };
  }

  const picks = Object.values(picksByGame).filter(Boolean).length;
  return { points: round1(points), correctPicks, gradedGames, pickedGraded, picks, byGame };
}

// Everything the score tab and leaderboard need about one player at one event.
export function totalsFor(state, profileId, matches, eventKey) {
  const match = scorePredictions(matches, state.predictionsByProfile?.[profileId] || {});
  const bracket = scoreBracket(
    matches,
    bracketEntriesForEvent(state.bracketPicksByProfile?.[profileId], eventKey),
    bracketEntriesForEvent(state.bracketScoreByProfile?.[profileId], eventKey)
  );
  // Adjustments are per event: { [eventKey]: { points, reason } } (a bare number = every event).
  const adj = state.pointAdjustments?.[profileId];
  const adjustment = typeof adj === "number" ? adj : Number(adj?.[eventKey]?.points || 0);
  const adjustmentReason = typeof adj === "object" && adj ? adj[eventKey]?.reason || "" : "";
  return {
    points: round1(match.points + bracket.points + adjustment),
    matchPoints: match.points,
    bracketPoints: bracket.points,
    adjustment,
    adjustmentReason,
    correct: match.correct + bracket.correctPicks,
    graded: match.graded + bracket.pickedGraded,
    match,
    bracket
  };
}

// Competition ranking: equal points share a rank (1, 1, 3), highest first, then by name.
export function rankRows(rows) {
  const sorted = [...rows].sort((a, b) => b.points - a.points || String(a.name).localeCompare(String(b.name)));
  let rank = 0;
  return sorted.map((row, index) => {
    if (index === 0 || row.points !== sorted[index - 1].points) rank = index + 1;
    const tied = sorted.some((other, i) => i !== index && other.points === row.points);
    return { ...row, rank, tied };
  });
}

// Did this player take part in this event (a pick, a bracket pick or an admin adjustment)?
export function playedEvent(totals) {
  return totals.match.total > 0 || totals.bracket.picks > 0 || totals.adjustment !== 0;
}

// One row per player who took part in this event (guest excluded), scored for that event.
// Someone who never picked here isn't "last with 0 points" - they just aren't in it.
export function playerRows(state, matches, eventKey) {
  const ids = new Set([...Object.keys(state.profiles || {}), ...Object.keys(state.predictionsByProfile || {}), ...Object.keys(state.bracketPicksByProfile || {})]);
  ids.delete("guest");
  const rows = [];
  for (const id of ids) {
    const totals = totalsFor(state, id, matches, eventKey);
    if (playedEvent(totals)) rows.push({ id, name: state.profiles?.[id]?.name || "Player", teamId: state.profileTeams?.[id] || null, ...totals });
  }
  return rows;
}

// Teams by total points, with size and average so a big team doesn't just win by being big.
export function teamRowsFrom(players, groups = {}) {
  const teams = {};
  for (const player of players) {
    if (!player.teamId || !groups[player.teamId]) continue;
    teams[player.teamId] = teams[player.teamId] || { id: player.teamId, name: groups[player.teamId].name || player.teamId, points: 0, members: 0 };
    teams[player.teamId].points += player.points;
    teams[player.teamId].members += 1;
  }
  return Object.values(teams).map((t) => ({ ...t, points: round1(t.points), average: round1(t.points / t.members) }));
}

// How everyone picked one match (or bracket game, with domain bracketPicksByProfile and
// key "<event>:<game>"). Only shown once it locks, so nobody can just follow the crowd.
export function crowdPicks(state, key, domain = "predictionsByProfile") {
  let red = 0;
  let blue = 0;
  for (const [id, picks] of Object.entries(state[domain] || {})) {
    if (id === "guest") continue;
    const pick = domain === "predictionsByProfile" ? picks?.[key]?.winner : picks?.[key];
    if (pick === "red") red += 1;
    else if (pick === "blue") blue += 1;
  }
  return { red, blue, total: red + blue };
}
