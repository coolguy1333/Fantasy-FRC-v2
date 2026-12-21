const test = require("node:test");
const assert = require("node:assert/strict");
const { startServer, token } = require("./helpers/server");

let s;
const boss = token("boss");
const alice = token("alice");
const bob = token("bob");

test.before(async () => {
  s = await startServer({ GLOBAL_ADMIN_EMAILS: "boss@example.com" });
});
test.after(async () => {
  await s.stop();
  s.cleanup();
});

const getState = async (tok) => (await s.call("GET", "/api/state", { tok })).json;
const putState = (tok, payload, updatedAt) => s.call("PUT", "/api/state", { tok, body: { payload, updatedAt } });
async function save(tok, mutate) {
  const { payload, updatedAt } = await getState(tok);
  mutate(payload);
  return putState(tok, payload, updatedAt);
}

test("health is public and cheap", async () => {
  const res = await s.call("GET", "/api/health");
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { ok: true });
});

test("unknown API routes, bad JSON and missing assets are proper errors", async () => {
  assert.equal((await s.call("GET", "/api/nope")).status, 404);
  const bad = await fetch(`${s.base}/api/auth/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
  assert.equal(bad.status, 400);
  assert.equal((await fetch(`${s.base}/js/missing.js`)).status, 404);
  const page = await fetch(`${s.base}/some/page`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /html/);
});

test("the web manifest and its icons are served", async () => {
  const manifest = await fetch(`${s.base}/manifest.webmanifest`);
  assert.equal(manifest.status, 200);
  assert.match(manifest.headers.get("content-type"), /json/);
  const icons = (await manifest.json()).icons;
  assert.ok(icons.length >= 2);
  for (const icon of icons) {
    const res = await fetch(`${s.base}/${icon.src}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
  }
});

test("responses are compressed", async () => {
  const res = await fetch(`${s.base}/js/views/matches.js`, { headers: { "accept-encoding": "gzip" } });
  assert.equal(res.headers.get("content-encoding"), "gzip");
});

test("state endpoints require a valid token", async () => {
  assert.equal((await s.call("GET", "/api/state")).status, 401);
  assert.equal((await s.call("GET", "/api/state", { tok: token("x", { bad: true }) })).status, 401);
});

test("an unverified email never grants admin", async () => {
  const spoof = token("mallory", { email: "boss@example.com", email_verified: false });
  const res = await s.call("POST", "/api/auth/verify", { body: { idToken: spoof } });
  assert.equal(res.json.isGlobalAdmin, false);
  const real = await s.call("POST", "/api/auth/verify", { body: { idToken: boss } });
  assert.equal(real.json.isGlobalAdmin, true);
});

test("stale writes get 409 instead of a permanent 403 or silent overwrite", async () => {
  const bobView = await getState(bob);
  await save(alice, (p) => { p.profiles.alice = { name: "Alice" }; });
  bobView.payload.profiles.bob = { name: "Bob" };
  const stale = await putState(bob, bobView.payload, bobView.updatedAt);
  assert.equal(stale.status, 409);
  const fresh = await save(bob, (p) => { p.profiles.bob = { name: "Bob" }; });
  assert.equal(fresh.status, 200);
  const missing = await s.call("PUT", "/api/state", { tok: bob, body: { payload: (await getState(bob)).payload } });
  assert.equal(missing.status, 400);
});

test("admin-only data is hidden from non-admins and can't be clobbered by them", async () => {
  const fb = await save(boss, (p) => {
    p.feedback.push({ profileId: "boss", name: "Carol", contact: "carol@private.example", message: "hi", at: 1 });
    p.globalAdminEmails.push("second@example.com");
  });
  assert.equal(fb.status, 200);
  const seen = (await getState(alice)).payload;
  assert.deepEqual(seen.feedback, []);
  assert.deepEqual(seen.globalAdminEmails, []);
  // A normal non-admin save (whose copy of those domains is empty) must not erase them.
  assert.equal((await save(alice, (p) => { p.profiles.alice = { name: "Alice 2" }; })).status, 200);
  const adminView = (await getState(boss)).payload;
  assert.equal(adminView.feedback.length, 1);
  assert.deepEqual(adminView.globalAdminEmails, ["second@example.com"]);
  // ...and can't smuggle in an admin grant.
  const grab = await save(alice, (p) => { p.globalAdminEmails = ["alice@example.com"]; });
  assert.equal(grab.status, 200);
  assert.deepEqual((await getState(boss)).payload.globalAdminEmails, ["second@example.com"]);
});

test("feedback is limited in bytes, not just characters", async () => {
  const wide = "\u0800".repeat(1500); // 3 bytes each in UTF-8
  assert.equal((await s.call("POST", "/api/feedback", { tok: alice, body: { name: wide, contact: wide, message: wide } })).status, 200);
  const stored = (await getState(boss)).payload.feedback.at(-1);
  assert.ok(Buffer.byteLength(stored.message) <= 4000, `message is ${Buffer.byteLength(stored.message)} bytes`);
  assert.ok(Buffer.byteLength(stored.name) <= 200 && Buffer.byteLength(stored.contact) <= 400);
});

test("feedback goes through its own endpoint, needs sign-in and is capped", async () => {
  assert.equal((await s.call("POST", "/api/feedback", { body: { message: "x" } })).status, 401);
  assert.equal((await s.call("POST", "/api/feedback", { tok: alice, body: { message: "  " } })).status, 400);
  const ok = await s.call("POST", "/api/feedback", { tok: alice, body: { name: "Al", contact: "al@x", message: "m".repeat(5000) } });
  assert.equal(ok.status, 200);
  const stored = (await getState(boss)).payload.feedback.at(-1);
  assert.equal(stored.profileId, "alice");
  assert.equal(stored.message.length, 2000);
  assert.deepEqual((await getState(alice)).payload.feedback, []);
});

test("predictions lock server-side", async () => {
  const predict = (tok, key, value = { winner: "red", predictedAt: 1 }) =>
    save(tok, (p) => {
      const sub = tok === alice ? "alice" : tok === bob ? "bob" : "boss";
      p.predictionsByProfile[sub] = { ...(p.predictionsByProfile[sub] || {}), [key]: value };
    });
  // qm4 starts in 2.5h: open. qm3 in 2h: open. qm2 in 5 min: inside the 10 min window. qm1 already played.
  assert.equal((await predict(alice, "2099test_qm4")).status, 200);
  const played = await predict(alice, "2099test_qm1");
  assert.equal(played.status, 403);
  assert.equal(played.json.error, "prediction_locked");
  assert.equal((await predict(alice, "2099test_qm2")).status, 403);
  assert.equal((await predict(alice, "2099test_qm99")).status, 400);
  assert.equal((await predict(alice, "garbage")).status, 400);
  assert.equal((await predict(alice, "2099nope_qm1")).status, 400);
  // Editing an existing pick on an open match is fine; admins may fix locked ones.
  assert.equal((await predict(alice, "2099test_qm4", { winner: "blue", score: 80, predictedAt: 2 })).status, 200);
  assert.equal((await predict(boss, "2099test_qm1")).status, 200);
});

test("matches lock once TBA says they started, and untimed ones once the one before has a result", async () => {
  const predict = (key) => save(alice, (p) => { p.predictionsByProfile.alice = { ...(p.predictionsByProfile.alice || {}), [key]: { winner: "red" } }; });
  // qm1 played; qm2 has no time but qm1 has a result; qm3 has no time and qm2 has no
  // result; qm4 is scheduled 2h out but has an actual_time.
  assert.equal((await predict("2099locks_qm2")).status, 403, "untimed, previous match finished");
  assert.equal((await predict("2099locks_qm3")).status, 200, "untimed, previous match not finished");
  const started = await predict("2099locks_qm4");
  assert.equal(started.status, 403, "TBA reports it started");
  assert.equal(started.json.error, "prediction_locked");
});

test("Final 3 can't be picked once one alliance has won Finals 1 and 2", async () => {
  const pick = (key) => save(alice, (p) => { p.bracketPicksByProfile.alice = { ...(p.bracketPicksByProfile.alice || {}), [key]: "red" }; });
  const decided = await pick("2099finals:f3");
  assert.equal(decided.status, 403, "the same alliance won Final 1 and Final 2 (on different colours)");
  assert.equal(decided.json.error, "prediction_locked");
  assert.equal((await pick("2099finals2:f3")).status, 200, "1-1 in the finals: Final 3 is on");
});

test("bracket picks are per event and lock with their match", async () => {
  const pick = (key) => save(alice, (p) => { p.bracketPicksByProfile.alice = { ...(p.bracketPicksByProfile.alice || {}), [key]: "red" }; });
  assert.equal((await pick("2099test:u1")).status, 200); // bracket not in TBA yet: allowed
  assert.equal((await pick("u1")).status, 400); // legacy un-scoped key
});

test("playoff bracket picks lock per game using TBA's set numbers", async () => {
  const pick = (game) => save(alice, (p) => { p.bracketPicksByProfile.alice = { ...(p.bracketPicksByProfile.alice || {}), [`2099playoffs:${game}`]: "red" }; });
  // sf2 (u2) has been played, sf7 (u5) starts in 20 minutes, sf13 (l6) isn't scheduled yet.
  const played = await pick("u2");
  assert.equal(played.status, 403);
  assert.equal(played.json.error, "prediction_locked");
  assert.equal((await pick("l2")).status, 403);
  assert.equal((await pick("u5")).status, 200);
  assert.equal((await pick("l6")).status, 200);
});

const createTeam = async (tok, name, extra = {}) => (await s.call("POST", "/api/teams", { tok, body: { name, ...extra } })).json;

test("a team admin can remove a member; a stranger can't", async () => {
  const t1 = await createTeam(alice, "T1");
  assert.match(t1.code, /^[A-Z2-9]{5}$/, "the server makes the code");
  assert.equal((await s.call("POST", "/api/teams/join", { tok: bob, body: { code: t1.code.toLowerCase() } })).status, 200);
  const stranger = await save(bob, (p) => { delete p.profileTeams.alice; });
  assert.equal(stranger.status, 403);
  const admin = await save(alice, (p) => { delete p.profileTeams.bob; });
  assert.equal(admin.status, 200);
  assert.equal((await getState(alice)).payload.profileTeams.bob, undefined);
});

test("joining a team needs its code, checked by the server", async () => {
  const carol = token("carol");
  const t2 = await createTeam(alice, "T2");
  // Writing the document can't put you on someone else's team...
  const sneak = await save(carol, (p) => { p.profileTeams.carol = t2.teamId; });
  assert.equal(sneak.status, 403);
  assert.match(sneak.json.detail, /join_requires_code/);
  // ...the code endpoint can, and rejects bad codes.
  assert.equal((await s.call("POST", "/api/teams/join", { tok: carol, body: { code: "NOPE1" } })).status, 404);
  assert.equal((await s.call("POST", "/api/teams/join", { tok: carol, body: { code: "x" } })).status, 404);
  assert.equal((await s.call("POST", "/api/teams/join", { body: { code: t2.code } })).status, 401);
  const preview = await s.call("POST", "/api/teams/preview", { tok: carol, body: { code: t2.code.toLowerCase() } });
  assert.equal(preview.json.name, "T2");
  assert.equal((await getState(carol)).payload.profileTeams.carol, undefined); // previewing doesn't join
  const join = await s.call("POST", "/api/teams/join", { tok: carol, body: { code: t2.code } });
  assert.equal(join.status, 200);
  assert.equal(join.json.name, "T2");
  assert.equal((await getState(carol)).payload.profileTeams.carol, t2.teamId);
  // Leaving is a plain write.
  assert.equal((await save(carol, (p) => { delete p.profileTeams.carol; })).status, 200);
});

test("team codes are made by the server, private to the team, and never confirm a guess", async () => {
  const dave = token("dave");
  const eve = token("eve");
  const t3 = await createTeam(dave, "T3");
  const seenBy = async (tok) => (await getState(tok)).payload.teamInviteCodes;
  assert.equal((await seenBy(dave))[t3.teamId], t3.code);
  assert.equal((await seenBy(eve))[t3.teamId], undefined); // a stranger sees no codes at all
  assert.equal((await seenBy(boss))[t3.teamId], t3.code);
  // A stranger's ordinary save must not wipe the codes they can't see.
  assert.equal((await save(eve, (p) => { p.profiles.eve = { name: "Eve" }; })).status, 200);
  assert.equal((await seenBy(boss))[t3.teamId], t3.code);
  // A team made by writing the document (tabs from before /api/teams) gets a code
  // from the server, whatever code was sent - so sending someone's code as a guess
  // neither fails nor reveals anything.
  const guess = await save(eve, (p) => {
    p.groups.t4 = { name: "T4", createdAt: 4 };
    p.teamAdmins.t4 = ["eve"];
    p.teamInviteCodes.t4 = t3.code;
    p.profileTeams.eve = "t4";
  });
  assert.equal(guess.status, 200);
  const t4code = (await seenBy(eve)).t4;
  assert.match(t4code, /^[A-Z2-9]{5}$/);
  assert.notEqual(t4code, t3.code);
  assert.equal((await getState(boss)).payload.groups.t4.createdBy, "eve", "the server records who made it");
  // A team admin's new code comes from the server too.
  const fresh = await s.call("POST", `/api/teams/${t3.teamId}/code`, { tok: dave });
  assert.equal(fresh.status, 200);
  assert.notEqual(fresh.json.code, t3.code);
  assert.equal((await s.call("POST", `/api/teams/${t3.teamId}/code`, { tok: eve })).status, 403);
  // Even a site admin setting a clashing code gets a generic error, not "duplicate".
  const clash = await save(boss, (p) => { p.teamInviteCodes.t4 = fresh.json.code; });
  assert.equal(clash.status, 400);
  assert.deepEqual(clash.json, { error: "invalid_payload" });
});

test("a player can make at most 3 teams", async () => {
  const fay = token("fay");
  for (const name of ["A", "B", "C"]) assert.equal((await s.call("POST", "/api/teams", { tok: fay, body: { name } })).status, 200);
  const fourth = await s.call("POST", "/api/teams", { tok: fay, body: { name: "D" } });
  assert.equal(fourth.status, 403);
  assert.equal(fourth.json.error, "team_limit_reached");
  // The document route has the same limit.
  const viaDoc = await save(fay, (p) => {
    p.groups.fayD = { name: "D", createdAt: 1 };
    p.teamAdmins.fayD = ["fay"];
    p.profileTeams.fay = "fayD";
  });
  assert.equal(viaDoc.status, 403);
  assert.equal(viaDoc.json.error, "team_limit_reached");
  // Site admins aren't limited; they can also make a team without joining it.
  const forOthers = await createTeam(boss, "Made for others", { join: false });
  assert.ok(forOthers.teamId);
  assert.deepEqual((await getState(boss)).payload.teamAdmins[forOthers.teamId], []);
  assert.equal((await s.call("POST", "/api/teams", { tok: fay, body: { name: " " } })).status, 400);
});

test("a team can't be made by writing only its admin list", async () => {
  const gus = token("gus");
  const res = await save(gus, (p) => { p.teamAdmins.gusGhost = ["gus"]; });
  assert.equal(res.status, 403);
  assert.match(res.json.detail, /not_team_admin/);
  assert.equal((await getState(boss)).payload.teamAdmins.gusGhost, undefined);
});

test("a team admin can promote members only, not anyone they like", async () => {
  const hal = token("hal");
  const ivy = token("ivy");
  const t = await createTeam(hal, "Promoters");
  // ivy isn't on the team: she can't be made one of its admins.
  const outsider = await save(hal, (p) => { p.teamAdmins[t.teamId] = [...p.teamAdmins[t.teamId], "ivy"]; });
  assert.equal(outsider.status, 403);
  assert.match(outsider.json.detail, /not_a_member/);
  assert.deepEqual((await getState(boss)).payload.teamAdmins[t.teamId], ["hal"]);
  // Once she joins with the code, she can.
  assert.equal((await s.call("POST", "/api/teams/join", { tok: ivy, body: { code: t.code } })).status, 200);
  const member = await save(hal, (p) => { p.teamAdmins[t.teamId] = [...p.teamAdmins[t.teamId], "ivy"]; });
  assert.equal(member.status, 200);
  assert.deepEqual((await getState(boss)).payload.teamAdmins[t.teamId], ["hal", "ivy"]);
});

test("oversized fields are rejected", async () => {
  const res = await save(alice, (p) => { p.profiles.alice = { name: "x".repeat(500) }; });
  assert.equal(res.status, 400);
});

test("TBA proxy validates keys and passes data through", async () => {
  assert.equal((await s.call("GET", `/api/tba/event/${"a".repeat(80)}/matches`)).status, 400);
  assert.equal((await s.call("GET", "/api/tba/event/not_a_key/matches")).status, 400);
  const ok = await s.call("GET", "/api/tba/event/2099test/matches");
  assert.equal(ok.status, 200);
  assert.equal(ok.json.length, 4);
  assert.equal((await s.call("GET", "/api/tba/event/2099zzzz/matches")).status, 404);
  assert.equal((await s.call("GET", "/api/tba/events/2099/simple")).status, 200);
});

test("TBA event keys are matched without case, sharing one cache entry", async () => {
  const lower = await s.call("GET", "/api/tba/event/2099test/matches");
  const upper = await s.call("GET", "/api/tba/event/2099TEST/matches");
  assert.equal(upper.status, 200, "the key is lowercased before asking TBA");
  assert.deepEqual(upper.json, lower.json);
  assert.equal(upper.headers.get("x-data-as-of"), lower.headers.get("x-data-as-of"), "served from the same cache entry");
});
