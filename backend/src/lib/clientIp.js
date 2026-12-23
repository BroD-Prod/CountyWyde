// The one place that decides which IP address a request came from. Rate
// limits, IP blocks, the admin audit log and admin sign-in alerts all use it.
//
// Proxy headers are easy to forge, so they are only believed when the
// deployment says a proxy is really there:
//
//   TRUST_PROXY=none     Use the TCP peer address. Default outside production.
//   TRUST_PROXY=1        One trusted proxy in front (Railway's edge): use the
//                        LAST X-Forwarded-For entry, the one that proxy
//                        appended. Earlier entries are client-supplied.
//                        Default in production.
//
//   CLOUDFLARE_PROXY=true
//                        Traffic comes through Cloudflare (proxied DNS or a
//                        Cloudflare Tunnel). If the address found above is a
//                        Cloudflare edge address, or one listed in
//                        CLOUDFLARE_TRUSTED_PROXIES (e.g. the private address
//                        of the cloudflared tunnel service), use the
//                        CF-Connecting-IP header Cloudflare sets. A request
//                        that did not come through Cloudflare cannot set it.
const net = require("node:net");
const crypto = require("node:crypto");

// Published at https://www.cloudflare.com/ips-v4/ and /ips-v6/ (checked
// 2026-12-10). They change rarely; add new ranges with
// CLOUDFLARE_TRUSTED_PROXIES until this list is updated.
const CLOUDFLARE_RANGES = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
];

function normalizeIp(value) {
  let ip = String(value || "").trim();
  if (ip.startsWith("[") && ip.includes("]")) ip = ip.slice(1, ip.indexOf("]"));
  // IPv4 addresses seen on an IPv6 socket look like ::ffff:203.0.113.7
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) ip = mapped[1];
  return net.isIP(ip) ? ip : "";
}

function buildBlockList(cidrs) {
  const list = new net.BlockList();
  for (const entry of cidrs) {
    const [address, prefixText] = String(entry).trim().split("/");
    const ip = normalizeIp(address);
    if (!ip) continue;
    const type = net.isIP(ip) === 6 ? "ipv6" : "ipv4";
    const prefix = prefixText === undefined ? (type === "ipv6" ? 128 : 32) : Number(prefixText);
    if (!Number.isInteger(prefix)) continue;
    list.addSubnet(ip, prefix, type);
  }
  return list;
}

let cachedConfigKey = null;
let cachedConfig = null;

function config() {
  const key = [
    process.env.NODE_ENV,
    process.env.TRUST_PROXY,
    process.env.CLOUDFLARE_PROXY,
    process.env.CLOUDFLARE_TRUSTED_PROXIES,
  ].join("|");
  if (key !== cachedConfigKey) {
    const trustProxy = String(
      process.env.TRUST_PROXY ?? (process.env.NODE_ENV === "production" ? "1" : "none"),
    )
      .trim()
      .toLowerCase();
    const extra = String(process.env.CLOUDFLARE_TRUSTED_PROXIES || "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    cachedConfig = {
      trustOneHop: trustProxy === "1" || trustProxy === "true",
      cloudflare: String(process.env.CLOUDFLARE_PROXY || "").trim().toLowerCase() === "true",
      cloudflareList: buildBlockList([...CLOUDFLARE_RANGES, ...extra]),
    };
    cachedConfigKey = key;
  }
  return cachedConfig;
}

function isTrustedCloudflareHop(ip) {
  const normalized = normalizeIp(ip);
  if (!normalized) return false;
  return config().cloudflareList.check(normalized, net.isIP(normalized) === 6 ? "ipv6" : "ipv4");
}

// The frontend's /api proxy (frontend/proxy.ts) sends the visitor's address
// in X-CountyWyde-Client-IP together with PROXY_SHARED_SECRET. Without this,
// every proxied request would look like it came from the frontend server,
// so all visitors would share one rate limit. The header is believed only
// with the right secret, so a client can't pick its own address.
function proxiedClientIp(req) {
  const secret = String(process.env.PROXY_SHARED_SECRET || "");
  if (secret.length < 32) return "";
  const sent = String(req?.headers?.["x-countywyde-proxy-secret"] || "");
  const a = crypto.createHash("sha256").update(sent).digest();
  const b = crypto.createHash("sha256").update(secret).digest();
  if (!crypto.timingSafeEqual(a, b)) return "";
  return normalizeIp(req?.headers?.["x-countywyde-client-ip"]);
}

function getClientIp(req) {
  const proxied = proxiedClientIp(req);
  if (proxied) return proxied;

  const { trustOneHop, cloudflare } = config();
  let ip = normalizeIp(req?.socket?.remoteAddress);

  if (trustOneHop) {
    const hops = String(req?.headers?.["x-forwarded-for"] || "")
      .split(",")
      .map((hop) => hop.trim())
      .filter(Boolean);
    const lastHop = normalizeIp(hops.at(-1));
    if (lastHop) ip = lastHop;
  }

  if (cloudflare && ip && isTrustedCloudflareHop(ip)) {
    const connecting = normalizeIp(req?.headers?.["cf-connecting-ip"]);
    if (connecting) ip = connecting;
  }

  return ip || "unknown";
}

module.exports = { getClientIp, isTrustedCloudflareHop, CLOUDFLARE_RANGES };
