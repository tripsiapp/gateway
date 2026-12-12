/**
 * Viewer geo context for Partners offer audiences (docs/plans/2026-12-11-backend-geo-discovery-offers.md).
 *
 * Partners offer endpoints receive listing ids only, never a location. The gateway remembers, per
 * bearer token (hashed), the location the app last sent to a home feed and forwards it to
 * partners-api as a signed header. The device GPS (`latitude`/`longitude`) and the Travel mode
 * pin (`searchLatitude`/`searchLongitude`) are kept apart: the pin may show an offer, only the
 * device point may claim one. A feed request without GPS keeps only the pin, and one with neither
 * clears the observation so the IP decides. Nothing here is logged.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import net from 'node:net';

export const VIEWER_GEO_HEADER = 'x-tripsi-viewer-geo';

const FEED_PATHS = new Set(['/spots/home-feed', '/spot/home-feed', '/restaurants/home-feed', '/hotels/home-feed']);
const CONTEXT_PATHS = ['/partners', '/users/feed', '/stories', '/posts/business'];

function needsContext(pathname) {
  return CONTEXT_PATHS.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}
const MAX_OBSERVATIONS = 200_000;
const MAX_IP_ENTRIES = 100_000;
const IP_HIT_TTL_MS = 60 * 60_000;
const IP_MISS_TTL_MS = 5 * 60_000;
const IP_PENDING_TTL_MS = 60_000;
const IP_LOOKUP_TIMEOUT_MS = 1_500;

const nonPublicNets = new net.BlockList();
for (const [address, prefix, family] of [
  ['10.0.0.0', 8, 'ipv4'], ['172.16.0.0', 12, 'ipv4'], ['192.168.0.0', 16, 'ipv4'], ['127.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'], ['100.64.0.0', 10, 'ipv4'], ['::1', 128, 'ipv6'], ['fc00::', 7, 'ipv6'], ['fe80::', 10, 'ipv6'],
]) {
  nonPublicNets.addSubnet(address, prefix, family);
}

function isPublicIp(ip) {
  const family = net.isIP(ip);
  if (!family) return false;
  return !nonPublicNets.check(ip, family === 6 ? 'ipv6' : 'ipv4');
}

function msFrom(env, key, fallback) {
  if (env[key] === undefined || String(env[key]).trim() === '') return fallback;
  const value = Number(env[key]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function point(latitude, longitude) {
  if (typeof latitude !== 'string' || typeof longitude !== 'string') return null;
  if (latitude.trim() === '' || longitude.trim() === '') return null;
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { latitude: lat, longitude: lng };
}

function countryCode(value) {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  // XX = unknown and T1 = Tor in Cloudflare's country header.
  return /^[A-Z]{2}$/.test(code) && code !== 'XX' && code !== 'T1' ? code : null;
}

function tokenKey(req) {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(String(req.headers.authorization ?? ''));
  return match ? createHash('sha256').update(match[1]).digest('hex') : null;
}

function remember(map, key, value, max) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

export function signViewerGeo(payload, key) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = createHmac('sha256', key).update(body).digest('base64url');
  return `${body}.${signature}`;
}

/** Same check partners-api runs; kept here for the gateway tests. */
export function verifyViewerGeo(value, key, now = Date.now(), maxAgeMs = 60_000) {
  if (typeof value !== 'string' || !key) return null;
  const [body, signature, extra] = value.split('.');
  if (!body || !signature || extra !== undefined) return null;
  const expected = Buffer.from(createHmac('sha256', key).update(body).digest('base64url'));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (payload?.v !== 1 || typeof payload.iat !== 'number' || Math.abs(now - payload.iat) > maxAgeMs) return null;
    return payload;
  } catch {
    return null;
  }
}

/**
 * `env`: GATEWAY_CONTEXT_SIGNING_KEY (no key = no context header), GATEWAY_AUDIENCE_LOCATION_TTL_MS
 * (30 min), GATEWAY_IP_REGION_LOOKUP=1 + IP_GEO_API_KEY to add the IPinfo point for viewers with
 * no observed location, GATEWAY_IPINFO_BASE_URL (tests).
 */
export function createViewerGeo(env = process.env, { now = Date.now, fetchImpl = globalThis.fetch } = {}) {
  const signingKey = String(env.GATEWAY_CONTEXT_SIGNING_KEY ?? '').trim();
  const ttlMs = msFrom(env, 'GATEWAY_AUDIENCE_LOCATION_TTL_MS', 30 * 60_000);
  const ipToken = String(env.IP_GEO_API_KEY ?? '').trim();
  const ipLookup = env.GATEWAY_IP_REGION_LOOKUP === '1' && ipToken !== '' && typeof fetchImpl === 'function';
  const ipBase = String(env.GATEWAY_IPINFO_BASE_URL ?? 'https://ipinfo.io').replace(/\/+$/, '');
  const observations = new Map();
  const ipPoints = new Map();

  async function lookup(ip) {
    let result = null;
    try {
      const response = await fetchImpl(`${ipBase}/${encodeURIComponent(ip)}/json?token=${encodeURIComponent(ipToken)}`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(IP_LOOKUP_TIMEOUT_MS),
      });
      if (response.ok) {
        const body = await response.json();
        const [lat, lng] = typeof body?.loc === 'string' ? body.loc.split(',') : [];
        result = point(lat, lng);
      }
    } catch {
      result = null;
    }
    remember(ipPoints, ip, { point: result, expiresAt: now() + (result ? IP_HIT_TTL_MS : IP_MISS_TTL_MS) }, MAX_IP_ENTRIES);
  }

  /** Starts (or joins) the lookup for `ip`; resolves once it is cached. */
  function startLookup(ip) {
    const cached = ipPoints.get(ip);
    if (cached?.pending) return cached.pending;
    const pending = lookup(ip);
    remember(ipPoints, ip, { point: null, expiresAt: now() + IP_PENDING_TTL_MS, pending }, MAX_IP_ENTRIES);
    return pending;
  }

  /** Cached IPinfo point, or null while the first lookup runs in the background (never blocks). */
  function ipPointFor(ip) {
    if (!ipLookup || !isPublicIp(ip)) return null;
    const cached = ipPoints.get(ip);
    if (cached && cached.expiresAt > now()) return cached.point;
    void startLookup(ip);
    return null;
  }

  /** A home feed the app sent without GPS or Travel pin: the services center it on the IP point. */
  function unlocatedFeed(pathname, searchParams) {
    if (!FEED_PATHS.has(pathname) || !searchParams) return false;
    return !point(searchParams.get('latitude'), searchParams.get('longitude'))
      && !point(searchParams.get('searchLatitude'), searchParams.get('searchLongitude'));
  }

  return {
    /**
     * Promise to await before `headerFor` on a home feed without GPS whose IP point is not cached
     * yet (bounded by the lookup timeout), else null: the first feed already gets the city.
     */
    ready({ req, pathname, searchParams, origin }) {
      if (!signingKey || !ipLookup || req.method !== 'GET' || !unlocatedFeed(pathname, searchParams)) return null;
      if (!isPublicIp(origin.ip)) return null;
      const cached = ipPoints.get(origin.ip);
      if (cached && cached.expiresAt > now() && !cached.pending) return null;
      return startLookup(origin.ip);
    },

    /** Call with the upstream status once a response arrives. */
    observe({ req, pathname, searchParams, statusCode }) {
      if (!signingKey || req.method !== 'GET' || !FEED_PATHS.has(pathname)) return;
      if (!statusCode || statusCode < 200 || statusCode >= 300) return;
      if (searchParams.get('purpose') === 'map') return;
      const key = tokenKey(req);
      if (!key) return;
      const device = point(searchParams.get('latitude'), searchParams.get('longitude'));
      const travel = point(searchParams.get('searchLatitude'), searchParams.get('searchLongitude'));
      if (!device && !travel) {
        observations.delete(key);
        return;
      }
      const at = now();
      remember(observations, key, {
        device,
        travel,
        countryCode: countryCode(searchParams.get('countryCode')),
        observedAt: new Date(at).toISOString(),
        expiresAt: at + ttlMs,
      }, MAX_OBSERVATIONS);
    },

    /** Signed context for routes that need it, else null. */
    headerFor({ req, pathname, searchParams, origin }) {
      if (!signingKey) return null;
      const ipCountry = () => (origin.viaCloudflare ? countryCode(req.headers['cf-ipcountry']) : null);
      // A feed without a point never uses an earlier observation: only the IP decides.
      if (unlocatedFeed(pathname, searchParams)) {
        const ipCountryCode = ipCountry();
        return signViewerGeo({
          v: 1, iat: now(), devicePoint: null, travelPoint: null,
          countryCode: ipCountryCode, ipCountryCode, ipPoint: ipPointFor(origin.ip),
        }, signingKey);
      }
      if (!needsContext(pathname)) return null;
      const key = tokenKey(req);
      let seen = key ? observations.get(key) : undefined;
      if (seen && seen.expiresAt <= now()) {
        observations.delete(key);
        seen = undefined;
      }
      const ipCountryCode = ipCountry();
      return signViewerGeo({
        v: 1,
        iat: now(),
        devicePoint: seen?.device ? { ...seen.device, observedAt: seen.observedAt } : null,
        travelPoint: seen?.travel ? { ...seen.travel, observedAt: seen.observedAt } : null,
        countryCode: seen?.countryCode ?? ipCountryCode,
        ipCountryCode,
        ipPoint: seen ? null : ipPointFor(origin.ip),
      }, signingKey);
    },
  };
}
