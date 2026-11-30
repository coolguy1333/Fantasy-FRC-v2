// One IPv6 visitor usually has a whole /64 network to pick addresses from, so
// limiting per address would let them rotate past any limit: group IPv6 by /64.
// IPv4 (and IPv4-mapped IPv6) is kept as is.
function rateLimitKey(ip) {
  const value = String(ip || "").trim().toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(value);
  if (mapped) return mapped[1];
  if (!value.includes(":")) return value;
  const [head, tail = ""] = value.split("%")[0].split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = value.includes("::") ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

module.exports = { rateLimitKey };
