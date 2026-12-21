// Size and shape limits, private picks until a match locks, and that data saved
// before these rules existed keeps loading and saving.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");
const { startServer, token } = require("./helpers/server");
const { checkStateSize, MAX_STATE_BYTES } = require("../server/state/shape");
const { emptyState } = require("../server/state/schema");

let s;
let dataDir;
const boss = token("boss");
const alice = token("alice");
const bob = token("bob");
const big = token("big");

// Saved by an older version: extra fields, and one player whose picks are over today's cap.
function legacyState() {
  const state = emptyState();
  state.profiles.old = { name: "Old Timer", teamNumber: "254", avatar: "legacy-field" };
  state.predictionsByProfile.old = { "2099test_qm4": { winner: "red", predictedAt: 1, note: "legacy" } };
  state.predictionsByProfile.big = {};
  for (let i = 1000; i < 6000; i += 1) state.predictionsByProfile.big[`2099test_qm${i}`] = { winner: "red", predictedAt: 1700000000000 };
  return state;
}

test.before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ffrc-hardening-"));
  const db = new Database(path.join(dataDir, "fantasyfrc.db"));
  db.exec("CREATE TABLE state (id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL)");
  db.prepare("INSERT INTO state (id, payload, updated_at) VALUES (?, ?, ?)").run("shared-state", JSON.stringify(legacyState()), 1000);
  db.close();
  s = await startServer({ DATA_DIR: dataDir, GLOBAL_ADMIN_EMAILS: "boss@example.com" });
});
test.after(async () => {
  await s.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const getState = async (tok, query = "") => (await s.call("GET", `/api/state${query}`, { tok })).json;
const patch = async (tok, body) => s.call("PATCH", "/api/state", { tok, body: { updatedAt: (await getState(tok)).updatedAt, patch: body } });
const myPicks = (sub, picks) => ({ predictionsByProfile: { deep: { [sub]: { set: picks } } } });

test("data saved before these rules loads unchanged", async () => {
  const stored = (await getState(boss)).payload;
  const legacy = legacyState();
  assert.deepEqual(stored.profiles.old, legacy.profiles.old);
  assert.deepEqual(stored.predictionsByProfile.old, legacy.predictionsByProfile.old);
  assert.equal(Object.keys(stored.predictionsByProfile.big).length, 5000);
});

test("a changed entry keeps only its known fields, with the right types", async () => {
  assert.equal((await patch(alice, myPicks("alice", { "2099test_qm4": { winner: "red", score: 80, predictedAt: 5, hack: "x" } }))).status, 200);
  assert.deepEqual((await getState(alice)).payload.predictionsByProfile.alice["2099test_qm4"], { winner: "red", score: 80 });
  for (const bad of [{ winner: "green" }, { winner: "red", score: 1.5 }, { winner: "red", score: 1000 }, { score: null }, "red"]) {
    const res = await patch(alice, myPicks("alice", { "2099test_qm3": bad }));
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
  assert.equal((await patch(alice, { profiles: { set: { alice: { name: 5 } } } })).status, 400);
  assert.equal((await patch(alice, { profileSetupDone: { set: { alice: "yes" } } })).status, 400);
  assert.equal((await patch(alice, { profiles: { set: { alice: { name: "Alice", teamNumber: "254", isAdmin: true } } } })).status, 200);
  assert.deepEqual((await getState(alice)).payload.profiles.alice, { name: "Alice", teamNumber: "254" });
  assert.equal((await patch(alice, { eventSummaries: { set: { alice: { anything: 1 } } } })).status, 200);
  assert.deepEqual((await getState(alice)).payload.eventSummaries.alice, {}, "eventSummaries has no fields yet");
});

test("a team admin's write can't change who made the team", async () => {
  const jo = token("jo");
  const made = await s.call("POST", "/api/teams", { tok: jo, body: { name: "Jo's" } });
  assert.equal(made.status, 200);
  const id = made.json.teamId;
  const res = await patch(jo, { groups: { set: { [id]: { name: "Jo's renamed", createdBy: "someone-else" } } } });
  assert.equal(res.status, 200);
  const team = (await getState(boss)).payload.groups[id];
  assert.equal(team.name, "Jo's renamed", "the rest of the edit goes through");
  assert.equal(team.createdBy, "jo", "createdBy stays as stored, so the team still counts toward the limit");
});

test("old entries are only checked where they change", async () => {
  // Adding a pick leaves the old pick (with its legacy fields) exactly as it was.
  const old = token("old");
  assert.equal((await patch(old, myPicks("old", { "2099test_qm3": { winner: "blue" } }))).status, 200);
  const picks = (await getState(boss)).payload.predictionsByProfile.old;
  assert.deepEqual(picks["2099test_qm4"], { winner: "red", predictedAt: 1, note: "legacy" });
  assert.deepEqual(picks["2099test_qm3"], { winner: "blue" });
  // Changing the profile drops the field this version doesn't know.
  assert.equal((await patch(old, { profiles: { set: { old: { name: "Old Timer", teamNumber: "254", avatar: "legacy-field" } } } })).status, 200);
  assert.equal((await getState(boss)).payload.profiles.old.avatar, "legacy-field", "re-saving it unchanged leaves it alone");
  assert.equal((await patch(old, { profiles: { set: { old: { name: "Old Timer II", teamNumber: "254", avatar: "legacy-field" } } } })).status, 200);
  assert.deepEqual((await getState(boss)).payload.profiles.old, { name: "Old Timer II", teamNumber: "254" });
});

test("an entry over its size cap can shrink but not grow", async () => {
  const grow = await patch(big, myPicks("big", { "2099test_qm4": { winner: "red" } }));
  assert.equal(grow.status, 400);
  assert.equal(grow.json.detail, "entry_too_large:predictionsByProfile");
  assert.equal((await patch(boss, myPicks("big", { "2099test_qm4": { winner: "red" } }))).status, 400, "site admins too");
  const shrink = await patch(boss, { predictionsByProfile: { deep: { big: { unset: ["2099test_qm1000", "2099test_qm1001"] } } } });
  assert.equal(shrink.status, 200);
  assert.equal(Object.keys((await getState(boss)).payload.predictionsByProfile.big).length, 4998);
});

test("the whole document has a size cap, which an oversized one can only shrink under", () => {
  const huge = { blob: "x".repeat(MAX_STATE_BYTES) };
  assert.throws(() => checkStateSize({}, huge), /invalid_payload/);
  assert.doesNotThrow(() => checkStateSize(huge, { blob: "x".repeat(MAX_STATE_BYTES - 10) }));
  assert.doesNotThrow(() => checkStateSize({}, { small: 1 }));
});

test("players' request bodies are limited to 256 KB; admins keep the big limit", async () => {
  const filler = "x".repeat(300 * 1024);
  const player = await patch(alice, { profiles: { set: { alice: { name: filler } } } });
  assert.equal(player.status, 413);
  const admin = await patch(boss, { profiles: { set: { boss: { name: filler } } } });
  assert.equal(admin.status, 400, "accepted for reading, then refused as too long a name");
});

test("other players' picks stay private until their match locks", async () => {
  // qm4 starts in 2.5h (open); qm1 has been played.
  assert.equal((await patch(bob, myPicks("bob", { "2099test_qm4": { winner: "blue", score: 70 } }))).status, 200);
  assert.equal((await patch(boss, myPicks("bob", { "2099test_qm1": { winner: "red" } }))).status, 200);
  const before = await getState(alice);
  assert.deepEqual(before.payload.predictionsByProfile.bob, { "2099test_qm1": { winner: "red" } }, "only the locked pick");
  assert.ok(before.lockStamp);
  assert.equal((await getState(bob)).payload.predictionsByProfile.bob["2099test_qm4"].winner, "blue", "your own picks are always visible");
  assert.equal((await getState(boss)).payload.predictionsByProfile.bob["2099test_qm4"].winner, "blue", "site admins see everything");
  // A poll that only sees bob's open pick change learns nothing.
  const since = before.updatedAt;
  assert.equal((await patch(bob, myPicks("bob", { "2099test_qm4": { winner: "red" } }))).status, 200);
  const quiet = await getState(alice, `?since=${since}&delta=1&admin=0&v=2&locks=${before.lockStamp}`);
  assert.equal(quiet.patch.predictionsByProfile, undefined, "nothing visible changed");
  // An admin locks qm4 early: the next poll brings bob's pick on it.
  assert.equal((await patch(boss, { adminByEvent: { set: { "2099test": { locks: { "2099test_qm4": "locked" } } } } })).status, 200);
  const reveal = await getState(alice, `?since=${quiet.updatedAt}&delta=1&admin=0&v=2&locks=${quiet.lockStamp}`);
  assert.equal(reveal.patch.predictionsByProfile.set.bob["2099test_qm4"].winner, "red");
  assert.notEqual(reveal.lockStamp, quiet.lockStamp);
  // Even with no new writes, a changed stamp alone brings what became visible.
  const sameVersion = await getState(alice, `?since=${reveal.updatedAt}&delta=1&admin=0&v=2&locks=${quiet.lockStamp}`);
  assert.equal(sameVersion.patch.predictionsByProfile.set.bob["2099test_qm4"].winner, "red");
  const unchanged = await getState(alice, `?since=${reveal.updatedAt}&delta=1&admin=0&v=2&locks=${reveal.lockStamp}`);
  assert.equal(unchanged.unchanged, true);
  // A stamp the server doesn't know: the whole (redacted) document.
  assert.ok((await getState(alice, `?since=${reveal.updatedAt}&delta=1&admin=0&v=2&locks=nope`)).payload);
  await patch(boss, { adminByEvent: { unset: ["2099test"] } });
});

test("bracket picks are private until their game locks", async () => {
  assert.equal((await patch(bob, { bracketPicksByProfile: { set: { bob: { "2099playoffs:u5": "red" } } } })).status, 200);
  assert.equal((await getState(alice)).payload.bracketPicksByProfile.bob?.["2099playoffs:u5"], undefined);
  assert.equal((await getState(boss)).payload.bracketPicksByProfile.bob["2099playoffs:u5"], "red");
});

test("a whole-document save from a player can't wipe or change picks they can't see", async () => {
  const { payload, updatedAt } = await getState(alice);
  payload.profiles.alice = { name: "Alice W" };
  assert.equal((await s.call("PUT", "/api/state", { tok: alice, body: { payload, updatedAt } })).status, 200);
  assert.equal((await getState(boss)).payload.predictionsByProfile.bob["2099test_qm4"].winner, "red", "bob's hidden pick survives");
  const second = await getState(alice);
  const bobQm1Before = second.payload.predictionsByProfile.bob["2099test_qm1"]?.winner;
  second.payload.predictionsByProfile.bob["2099test_qm1"] = { winner: bobQm1Before === "blue" ? "red" : "blue" };
  const res = await s.call("PUT", "/api/state", { tok: alice, body: { payload: second.payload, updatedAt: second.updatedAt } });
  // What a player sends for someone else is ignored outright (see the next test for why it isn't a 403).
  assert.equal(res.status, 200);
  assert.equal(res.json.updatedAt, second.updatedAt, "nothing was written");
  assert.equal((await getState(boss)).payload.predictionsByProfile.bob["2099test_qm1"]?.winner, bobQm1Before, "someone else's visible pick is unchanged");
});

test("guessing someone's hidden pick gets the same answer whether the guess is right or wrong", async () => {
  const hidden = (await getState(boss)).payload.predictionsByProfile.bob["2099test_qm4"];
  assert.ok(hidden?.winner, "bob has a pick alice can't see");
  assert.equal((await getState(alice)).payload.predictionsByProfile.bob?.["2099test_qm4"], undefined);
  const wrong = { winner: hidden.winner === "red" ? "blue" : "red" };
  const answers = [];
  for (const guess of [hidden, wrong]) {
    const viaPatch = await patch(alice, { predictionsByProfile: { deep: { bob: { set: { "2099test_qm4": guess } } } } });
    const mine = await getState(alice);
    mine.payload.predictionsByProfile.bob = { ...(mine.payload.predictionsByProfile.bob || {}), "2099test_qm4": guess };
    const viaPut = await s.call("PUT", "/api/state", { tok: alice, body: { payload: mine.payload, updatedAt: mine.updatedAt } });
    answers.push([viaPatch.status, viaPatch.json.error, viaPatch.json.detail, viaPut.status, viaPut.json.error]);
  }
  assert.deepEqual(answers[0], answers[1]);
  assert.equal(answers[0][0], 403, "a patch naming another player's picks is refused whatever it says");
  assert.deepEqual((await getState(boss)).payload.predictionsByProfile.bob["2099test_qm4"], hidden, "and bob's pick is untouched");
});

test("polls carry only small diffs, in the old format for older tabs", async () => {
  const start = await getState(boss);
  assert.equal((await patch(big, { profiles: { set: { big: { name: "Big" } } } })).status, 200);
  assert.equal((await patch(alice, myPicks("alice", { "2099test_qm3": { winner: "blue" } }))).status, 200);
  const v2 = await getState(boss, `?since=${start.updatedAt}&delta=1&admin=1&v=2`);
  assert.deepEqual(v2.patch.predictionsByProfile, { deep: { alice: { set: { "2099test_qm3": { winner: "blue" } } } } }, "one pick, not alice's whole map");
  const old = await getState(boss, `?since=${start.updatedAt}&delta=1&admin=1`);
  assert.equal(old.patch.predictionsByProfile.set.alice["2099test_qm3"].winner, "blue", "tabs without v=2 get the whole entry");
  // A write whose diff is big isn't kept in the log: polls across it get the whole document.
  const before = await getState(boss);
  const many = Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`p${i}`, { name: `Player number ${i} with a longish name` }]));
  assert.equal((await patch(boss, { profiles: { set: many } })).status, 200);
  const across = await getState(boss, `?since=${before.updatedAt}&delta=1&admin=1&v=2`);
  assert.ok(across.payload && !across.patch);
});
