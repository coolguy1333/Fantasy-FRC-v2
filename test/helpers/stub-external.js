// Preloaded (node --require) into a child server process so tests never touch
// Google or The Blue Alliance. Tokens are "x.<base64url json claims>.y".
const { OAuth2Client } = require("google-auth-library");

OAuth2Client.prototype.verifyIdToken = async ({ idToken }) => {
  const claims = JSON.parse(Buffer.from(String(idToken).split(".")[1] || "", "base64url").toString() || "null");
  if (!claims || claims.bad) throw new Error("Invalid token signature");
  if (claims.exp * 1000 < Date.now()) throw new Error("Token used too late");
  return { getPayload: () => claims };
};

const nowSec = () => Math.floor(Date.now() / 1000);
const teams = (n) => [0, 1, 2].map((i) => `frc${100 + ((n * 3 + i) % 900)}`);
// Shaped like The Blue Alliance's match objects: quals are numbered by
// match_number; double-elimination playoff games are comp_level "sf" numbered by
// set_number 1-13 (match_number 1); finals are set 1, match_number 1-3.
const match = (key, level, num, time, red, blue, set = 1) => ({
  key, comp_level: level, set_number: set, match_number: num, time, predicted_time: time,
  alliances: {
    red: { score: red, team_keys: red === undefined ? [] : teams(num + set) },
    blue: { score: blue, team_keys: blue === undefined ? [] : teams(num + set + 40) }
  }
});

// Demo event "2099demo" for exploring the UI: a live qualification schedule.
function demoQuals() {
  const t = nowSec();
  const out = [];
  for (let i = 1; i <= 24; i += 1) {
    const time = t + (i - 11) * 8 * 60;
    const played = i <= 10;
    out.push(match(`2099demo_qm${i}`, "qm", i, time, played ? 40 + ((i * 7) % 50) : -1, played ? 35 + ((i * 11) % 55) : -1));
  }
  return out;
}

// Demo event "2099playoffs": quals done, double-elimination bracket part-way through.
function demoPlayoffs() {
  const t = nowSec();
  const out = [];
  for (let i = 1; i <= 6; i += 1) out.push(match(`2099playoffs_qm${i}`, "qm", i, t - 86400 + i * 480, 50 + i, 45 + i));
  const scores = [[88, 71], [64, 90], [102, 99], [75, 60], [55, 81], [93, 92]];
  for (let set = 1; set <= 6; set += 1) out.push(match(`2099playoffs_sf${set}m1`, "sf", 1, t - 7200 + set * 900, scores[set - 1][0], scores[set - 1][1], set));
  out.push(match("2099playoffs_sf7m1", "sf", 1, t + 1200, -1, -1, 7));
  out.push(match("2099playoffs_sf8m1", "sf", 1, t + 2400, -1, -1, 8));
  for (let set = 9; set <= 13; set += 1) out.push({ ...match(`2099playoffs_sf${set}m1`, "sf", 1, null, -1, -1, set), predicted_time: null, time: null, alliances: { red: { score: -1, team_keys: [] }, blue: { score: -1, team_keys: [] } } });
  for (let m = 1; m <= 3; m += 1) out.push({ ...match(`2099playoffs_f1m${m}`, "f", m, null, -1, -1, 1), predicted_time: null, time: null, alliances: { red: { score: -1, team_keys: [] }, blue: { score: -1, team_keys: [] } } });
  return out;
}

// Finals fixtures. "2099finals": the same alliance won Final 1 (as red) and Final 2
// (as blue - TBA doesn't promise colours stay put), so Final 3 is never played.
// "2099finals2": Final 1 and Final 2 went to different alliances; Final 3 is on.
function finalsMatches(decided) {
  const t = nowSec();
  const A = ["frc254", "frc1678", "frc118"];
  const B = ["frc971", "frc2056", "frc1114"];
  const fin = (m, red, blue, redScore, blueScore, time) => ({
    key: `2099finals${decided ? "" : "2"}_f1m${m}`, comp_level: "f", set_number: 1, match_number: m, time, predicted_time: time,
    alliances: { red: { score: redScore, team_keys: red }, blue: { score: blueScore, team_keys: blue } }
  });
  return [
    fin(1, A, B, 120, 100, t - 3600),
    decided ? fin(2, B, A, 90, 130, t - 1800) : fin(2, A, B, 80, 140, t - 1800),
    fin(3, A, B, -1, -1, t + 3600)
  ];
}

// Fixture event "2099locks" for the lock rules: qm1 played; qm2 has no time but
// qm1 has a result, so it's closed; qm3 has no time and qm2 has no result, so it's
// open; qm4 is scheduled far ahead but TBA says it started (actual_time).
function lockRuleMatches() {
  const t = nowSec();
  return [
    match("2099locks_qm1", "qm", 1, t - 3600, 80, 60),
    { ...match("2099locks_qm2", "qm", 2, null, -1, -1), time: null, predicted_time: null },
    { ...match("2099locks_qm3", "qm", 3, null, -1, -1), time: null, predicted_time: null },
    { ...match("2099locks_qm4", "qm", 4, t + 7200, -1, -1), actual_time: t - 60 }
  ];
}

// Fixture event "2099test": one played, one locked-by-window, one open, one far in the future.
function fixtureMatches() {
  const t = nowSec();
  return [
    match("2099test_qm1", "qm", 1, t - 3600, 90, 70),
    match("2099test_qm2", "qm", 2, t + 300, -1, -1),
    match("2099test_qm3", "qm", 3, t + 7200, -1, -1),
    match("2099test_qm4", "qm", 4, t + 9000, -1, -1)
  ];
}

const realFetch = global.fetch;
global.fetch = async (url, opts) => {
  const u = String(url);
  if (!u.startsWith("https://www.thebluealliance.com/api/v3")) return realFetch(url, opts);
  const path = u.replace("https://www.thebluealliance.com/api/v3", "");
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (path === "/event/2099test/matches") return json(fixtureMatches());
  if (path === "/event/2099locks/matches") return json(lockRuleMatches());
  if (path === "/event/2099finals/matches") return json(finalsMatches(true));
  if (path === "/event/2099finals2/matches") return json(finalsMatches(false));
  if (path === "/event/2099demo/matches") return json(demoQuals());
  if (path === "/event/2099playoffs/matches") return json(demoPlayoffs());
  if (/^\/events\/\d{4}\/simple$/.test(path)) {
    const ev = (key, name, state) => ({ key, name, country: "USA", state_prov: state, start_date: "2000-01-01", end_date: "2100-01-01" });
    // Dated relative to today, for the "Within 3 / 10 days" event filter.
    const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
    const dated = (key, name, from) => ({ ...ev(key, name, "WA"), start_date: inDays(from), end_date: inDays(from + 2) });
    return json([
      ev("2099test", "Test Event", "CA"),
      ev("2099demo", "Silicon Valley Regional", "CA"),
      ev("2099playoffs", "Einstein Field Playoffs", "TX"),
      dated("2099soon", "Next Week Regional", 6),
      dated("2099later", "Next Month Regional", 30),
      ev("2099finals", "Finals Showdown", "MI")
    ]);
  }
  return json({ Error: "not found" }, 404);
};
