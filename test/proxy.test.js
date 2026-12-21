// Which address rate limits count against: TRUST_PROXY_HOPS and TRUST_CLOUDFLARE.
// The team-code limiter allows 20 requests a minute per client, so 21 requests
// from "one client" hit 429 and 21 from different clients don't.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startServer } = require("./helpers/server");

async function statuses(env, headersFor) {
  const s = await startServer(env);
  try {
    const out = [];
    for (let i = 0; i < 21; i += 1) out.push((await s.call("POST", "/api/teams/preview", { headers: headersFor(i), body: { code: "AAAAA" } })).status);
    return out;
  } finally {
    await s.stop();
    s.cleanup();
  }
}
const limited = (list) => list.includes(429);

test("TRUST_PROXY trusts one proxy by default", async () => {
  // Only the last X-Forwarded-For hop counts, so a client can't dodge the limit by
  // making up earlier hops.
  assert.ok(limited(await statuses({ TRUST_PROXY: "true" }, (i) => ({ "X-Forwarded-For": `10.0.0.${i}, 9.9.9.9` }))));
});

test("TRUST_PROXY_HOPS=2 reads the client from two proxies back", async () => {
  assert.ok(!limited(await statuses({ TRUST_PROXY: "true", TRUST_PROXY_HOPS: "2" }, (i) => ({ "X-Forwarded-For": `10.0.0.${i}, 9.9.9.9` }))));
  assert.ok(limited(await statuses({ TRUST_PROXY: "true", TRUST_PROXY_HOPS: "2" }, () => ({ "X-Forwarded-For": "10.0.0.1, 9.9.9.9" }))));
});

test("CF-Connecting-IP is ignored unless TRUST_CLOUDFLARE=true", async () => {
  const cf = (i) => ({ "CF-Connecting-IP": `203.0.113.${i}` });
  assert.ok(limited(await statuses({}, cf)), "off by default: a client can't pick its own bucket");
  assert.ok(!limited(await statuses({ TRUST_CLOUDFLARE: "true" }, cf)), "each visitor gets their own bucket");
  assert.ok(limited(await statuses({ TRUST_CLOUDFLARE: "true" }, () => ({ "CF-Connecting-IP": "203.0.113.7" }))), "one visitor is still limited");
});

// WebManager (github.com/coolguy1333/WebManager, webmanager/nginx.py) runs every
// app behind a Cloudflare tunnel and its own nginx, which sets
// "X-Forwarded-For $http_x_forwarded_for" - it passes the header on without adding
// itself - and sets TRUST_PROXY=true. Cloudflare appends each visitor's own IP to
// whatever X-Forwarded-For they sent. So the app sees "<anything the visitor sent>,
// <visitor's IP>" and, trusting one hop, uses the last entry: the visitor's IP.
test("behind WebManager and a Cloudflare tunnel, each visitor is rate limited on their own", async () => {
  const webManager = { TRUST_PROXY: "true" }; // what WebManager sets; TRUST_PROXY_HOPS and TRUST_CLOUDFLARE left at their defaults
  assert.ok(!limited(await statuses(webManager, (i) => ({ "X-Forwarded-For": `198.51.100.${i}` }))), "different visitors don't share a limit");
  assert.ok(limited(await statuses(webManager, (i) => ({ "X-Forwarded-For": `10.9.9.${i}, 198.51.100.7` }))), "a visitor can't dodge it by sending their own X-Forwarded-For");
});

test("IPv6 visitors are limited per /64, so rotating addresses doesn't help", async () => {
  const { rateLimitKey } = require("../server/ip");
  assert.equal(rateLimitKey("2001:db8:abcd:12:1::5"), "2001:db8:abcd:12::/64");
  assert.equal(rateLimitKey("2001:0db8:abcd:0012:ffff:1:2:3"), "2001:db8:abcd:12::/64");
  assert.equal(rateLimitKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(rateLimitKey("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(rateLimitKey("203.0.113.9"), "203.0.113.9");
  const webManager = { TRUST_PROXY: "true" };
  assert.ok(limited(await statuses(webManager, (i) => ({ "X-Forwarded-For": `2001:db8:abcd:12::${(i + 1).toString(16)}` }))), "same /64: one visitor");
  // Code guesses (what statuses() sends) are counted per /48: one home line can have 65,536 /64s.
  assert.ok(limited(await statuses(webManager, (i) => ({ "X-Forwarded-For": `2001:db8:abcd:${(i + 1).toString(16)}::1` }))), "same /48: still one visitor for code guesses");
  assert.ok(!limited(await statuses(webManager, (i) => ({ "X-Forwarded-For": `2001:db8:${(i + 1).toString(16)}:12::1` }))), "different /48s: different visitors");
});

test("one account can't keep guessing team codes by changing address", async () => {
  const { token } = require("./helpers/server");
  const s = await startServer({ TRUST_CLOUDFLARE: "true" });
  try {
    const guesser = token("guesser");
    const out = [];
    for (let i = 0; i < 45; i += 1) out.push((await s.call("POST", "/api/teams/preview", { tok: guesser, headers: { "CF-Connecting-IP": `203.0.113.${i}` }, body: { code: "AAAAA" } })).status);
    assert.ok(!out.slice(0, 40).includes(429), "the first 40 guesses in ten minutes are answered");
    assert.ok(out.slice(40).every((status) => status === 429), "after that the account is limited, whatever address it uses");
    assert.equal((await s.call("POST", "/api/teams/preview", { tok: token("someoneelse"), headers: { "CF-Connecting-IP": "198.51.100.9" }, body: { code: "AAAAA" } })).status, 404, "other accounts aren't affected");
  } finally {
    await s.stop();
    s.cleanup();
  }
});
