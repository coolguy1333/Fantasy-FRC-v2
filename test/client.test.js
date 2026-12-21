// The browser's scoring and sync code, run in Node: scoring rules the bracket
// shares with match picks, and what the store does when the server refuses a save.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { startServer, token } = require("./helpers/server");
const { gamesNotNeeded } = require("../server/state/locks");
const { createVisibility } = require("../server/state/visibility");

// Load the browser's ES modules from a scratch copy so this works on any Node version.
function clientDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ffrc-client-"));
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
  for (const file of ["scoring.js", "constants.js", "store.js", "api.js", "patch.js", "runtime.js"]) fs.copyFileSync(path.join(__dirname, "..", "public", "js", file), path.join(dir, file));
  return dir;
}
const load = (dir, file) => import(pathToFileURL(path.join(dir, file)).href);

const game = (key, level, set, num, red, blue, extra = {}) => ({
  key: `2099x_${key}`, comp_level: level, set_number: set, match_number: num,
  alliances: { red: { score: red, team_keys: ["frc1", "frc2", "frc3"] }, blue: { score: blue, team_keys: ["frc4", "frc5", "frc6"] } },
  ...extra
});

test("a playoff game level on points goes to the alliance TBA names as the winner", async () => {
  const { matchWinner, scoreBracket, gamesNotNeeded: clientNotNeeded } = await load(clientDir(), "scoring.js");
  const tiebreak = game("sf1m1", "sf", 1, 1, 100, 100, { winning_alliance: "red" });
  assert.equal(matchWinner(tiebreak), "red");
  assert.equal(matchWinner(game("qm1", "qm", 1, 1, 50, 50, { winning_alliance: "" })), "tie", "a real tie is still a tie");
  const scored = scoreBracket([tiebreak], { u1: "red" }, {});
  assert.equal(scored.correctPicks, 1);
  assert.ok(scored.points > 0);
  // Final 1 won on a tiebreak and Final 2 outright by the same alliance: no Final 3, on both sides.
  const finals = [game("f1m1", "f", 1, 1, 90, 90, { winning_alliance: "red" }), game("f1m2", "f", 1, 2, 120, 80), game("f1m3", "f", 1, 3, -1, -1)];
  assert.deepEqual([...clientNotNeeded(finals)], ["f3"]);
  assert.deepEqual([...gamesNotNeeded(finals)], ["f3"]);
});

test("a bracket score guess only counts with a winner pick, and only picked games count as finished", async () => {
  const { scoreBracket } = await load(clientDir(), "scoring.js");
  const played = [game("sf1m1", "sf", 1, 1, 120, 90), game("sf2m1", "sf", 2, 1, 70, 95)];
  const noPick = scoreBracket(played, {}, { u1: 120 });
  assert.equal(noPick.points, 0, "an exact score guess without a pick earns nothing");
  assert.equal(noPick.pickedGraded, 0, "games the player never picked aren't 'finished' picks");
  const picked = scoreBracket(played, { u1: "red" }, { u1: 120 });
  assert.equal(picked.pickedGraded, 1);
  assert.equal(picked.gradedGames, 2, "both games were graded");
  assert.ok(picked.byGame.u1.scorePoints > 0 && picked.byGame.u1.pickPoints > 0);
});

test("picks on playoff games listed after the qualifications ended become visible once played", async () => {
  const now = Date.now();
  const quals = [game("qm1", "qm", 1, 1, 50, 40, { time: now / 1000 - 7200 })];
  let tba = quals; // qualifications over, playoff schedule not published yet
  const vis = createVisibility({ getMatches: async () => tba });
  const state = { predictionsByProfile: { bob: { "2099x_qm1": { winner: "red" } } }, bracketPicksByProfile: { bob: { "2099x:u1": "red" } }, bracketScoreByProfile: {}, adminByEvent: {} };
  await vis.view(state, 1, now);
  tba = [...quals, game("sf1m1", "sf", 1, 1, 70, 60, { time: now / 1000 - 60 })];
  const later = await vis.view(state, 2, now + 10 * 60 * 1000);
  assert.ok(later.closed.has("2099x:u1"));
});

test("a refused save doesn't take the picks queued behind it down with it", async () => {
  const s = await startServer();
  const tok = token("alice");
  const realFetch = globalThis.fetch;
  try {
    const mem = new Map();
    globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
    globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
    globalThis.fetch = (p, init = {}) => realFetch(String(p).startsWith("http") ? p : s.base + p, { ...init, headers: { ...(init.headers || {}), authorization: `Bearer ${tok}`, origin: s.base } });
    const { store } = await load(clientDir(), "store.js");
    store.user = { sub: "alice" };
    await store.loadRemote({ force: true });
    const pick = (key, winner) => store.mutate((state) => { (state.predictionsByProfile.alice ||= {})[key] = { winner }; });
    const locked = pick("2099test_qm2", "red"); // inside the lock window: the server refuses it
    const open = pick("2099test_qm3", "blue"); // tapped while that save is in flight
    assert.equal((await locked).rejected, true);
    await open;
    const saved = async () => (await s.call("GET", "/api/state", { tok })).json.payload.predictionsByProfile.alice || {};
    for (let i = 0; i < 100 && !(await saved())["2099test_qm3"]; i += 1) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(await saved(), { "2099test_qm3": { winner: "blue" } }, "the open pick is saved, the locked one isn't");
    assert.deepEqual(store.state.predictionsByProfile.alice, { "2099test_qm3": { winner: "blue" } });
    assert.equal(store.syncError, "rejected", "the 'that pick locked' notice is still showing");
    store.stopPolling();
  } finally {
    globalThis.fetch = realFetch;
    await s.stop();
    s.cleanup();
  }
});
