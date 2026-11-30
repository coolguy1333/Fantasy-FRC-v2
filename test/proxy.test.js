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
