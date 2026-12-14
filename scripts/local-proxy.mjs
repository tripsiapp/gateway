#!/usr/bin/env node
/**
 * Local reverse proxy matching vercel.json path routing.
 * Same entry point as https://api.tripsi.app for the simulator / device.
 *
 *   npm run dev
 *
 * Listens on PORT (default 3080) and forwards:
 *   /file              → CDN_ORIGIN
 *   /config, /internal → CONFIG_ORIGIN
 *   /feedback          → FEEDBACK_ORIGIN
 *   /notifications     → NOTIFICATIONS_ORIGIN
 *   /posts             → POST_ORIGIN
 *   /stories           → STORIES_ORIGIN
 *   /rewards           → REWARDS_ORIGIN
 *   /users             → USER_MANAGEMENT_ORIGIN
 *   /commercial        → COMMERCIAL_API_ORIGIN
 *   /partners          → PARTNERS_API_ORIGIN
 *   /restaurants       → RESTAURANTS_ORIGIN
 *   /hotels            → HOTELS_ORIGIN
 *   /spots, /spot, /reviews, /review → SPOTS_ORIGIN
 *   /v1                → AI_ORIGIN (optional)
 */
import { realpathSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { createViewerGeo, VIEWER_GEO_HEADER } from './viewer-geo.mjs';

const PORT = Number(process.env.PORT) || 3080;

// Upstream Express services close idle keep-alive sockets after 5 s. Drop ours first so the
// gateway rarely reuses a socket the service is closing (that race surfaces as ECONNRESET 502s).
const UPSTREAM_AGENT_OPTIONS = { keepAlive: true, timeout: 4_000 };
const upstreamAgents = { http: new http.Agent(UPSTREAM_AGENT_OPTIONS), https: new https.Agent(UPSTREAM_AGENT_OPTIONS) };

// Long-lived streams (feature flags SSE) must not hit the upstream idle timeout.
const STREAM_PATHS = new Set(['/config/stream']);

function msFrom(env, key, fallback) {
  if (env[key] === undefined || String(env[key]).trim() === '') return fallback;
  const value = Number(env[key]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function sendJson(res, statusCode, message) {
  res.writeHead(statusCode, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ message, statusCode }));
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);

/**
 * Longer prefixes first so /spots wins over /spot. A route may list several env
 * keys; the first one that is set wins (used for renamed origins).
 */
const ROUTES = [
  ['/internal', 'CONFIG_ORIGIN'],
  ['/config', 'CONFIG_ORIGIN'],
  ['/feedback', 'FEEDBACK_ORIGIN'],
  ['/notifications', 'NOTIFICATIONS_ORIGIN'],
  ['/file', 'CDN_ORIGIN'],
  ['/posts', 'POST_ORIGIN'],
  ['/stories', 'STORIES_ORIGIN'],
  ['/rewards', 'REWARDS_ORIGIN'],
  ['/users', 'USER_MANAGEMENT_ORIGIN'],
  ['/commercial', 'COMMERCIAL_API_ORIGIN'],
  ['/partners', 'PARTNERS_API_ORIGIN'],
  ['/restaurants', 'RESTAURANTS_ORIGIN'],
  ['/hotels', 'HOTELS_ORIGIN'],
  ['/spots', 'SPOTS_ORIGIN'],
  ['/spot', 'SPOTS_ORIGIN'],
  ['/reviews', 'SPOTS_ORIGIN'],
  ['/review', 'SPOTS_ORIGIN'],
  ['/v1', 'AI_ORIGIN'],
].sort((a, b) => b[0].length - a[0].length);

function originFor(pathname, env) {
  for (const [prefix, envKeys] of ROUTES) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      const keys = Array.isArray(envKeys) ? envKeys : [envKeys];
      const envKey = keys.find((key) => (env[key] || '').trim()) ?? keys[0];
      const origin = (env[envKey] || '').trim().replace(/\/+$/, '');
      return { envKey, origin };
    }
  }
  return null;
}

function copyHeaders(src) {
  const out = {};
  for (const [key, value] of Object.entries(src)) {
    if (value == null) continue;
    if (HOP_BY_HOP.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  return out;
}

// https://www.cloudflare.com/ips-v4 and /ips-v6 (2026-12-05).
const CLOUDFLARE_RANGES = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
  '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32',
  '2a06:98c0::/29', '2c0f:f248::/32',
];
// Our own reverse proxy (Traefik on the VPS) reaches the gateway from a private network.
const PRIVATE_RANGES = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'];

function blockList(ranges) {
  const list = new net.BlockList();
  for (const range of ranges) {
    const [address, prefix] = range.split('/');
    list.addSubnet(address, Number(prefix), net.isIPv6(address) ? 'ipv6' : 'ipv4');
  }
  return list;
}
const cloudflareNets = blockList(CLOUDFLARE_RANGES);
const privateNets = blockList(PRIVATE_RANGES);

function inNets(list, ip) {
  const family = net.isIP(ip);
  return family !== 0 && list.check(ip, family === 6 ? 'ipv6' : 'ipv4');
}

const CLOUDFLARE_CLIENT_HEADERS = ['cf-connecting-ip', 'cf-ipcountry', 'true-client-ip'];

/**
 * The person's address, and whether Cloudflare's client headers can be believed.
 * - Loopback peer: the Cloudflare tunnel on the same host (QA) or local development.
 * - Private peer: our reverse proxy (Traefik); the hop before it is the last `x-forwarded-for`
 *   value, which Traefik sets itself for untrusted sources.
 * - `cf-connecting-ip` / `cf-ipcountry` count only when that hop is a Cloudflare address, so a
 *   request sent straight to the origin cannot pick its own IP (rate limits) or country (flags).
 */
export function clientOrigin(req) {
  let peer = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const header = req.headers['cf-connecting-ip'];
  const cloudflareIp = typeof header === 'string' && net.isIP(header.trim()) ? header.trim() : '';
  if (peer === '::1' || peer.startsWith('127.')) {
    return { ip: cloudflareIp || peer, viaCloudflare: true };
  }
  if (inNets(privateNets, peer)) {
    const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').map((v) => v.trim()).filter(Boolean);
    const hop = forwarded[forwarded.length - 1];
    if (hop && net.isIP(hop)) peer = hop;
  }
  if (cloudflareIp && inNets(cloudflareNets, peer)) return { ip: cloudflareIp, viaCloudflare: true };
  return { ip: peer || 'unknown', viaCloudflare: false };
}

async function proxy(req, res, env, viewerGeo) {
  const incoming = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = incoming.pathname;

  if (req.method === 'GET' && pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', service: 'gateway' }));
    return;
  }

  // Reject private routes before forwarding, including paths Express could decode
  // or normalize differently. Public callers never reach a service's internals.
  let normalized = pathname;
  try {
    for (let i = 0; i < 4; i += 1) {
      const decoded = decodeURIComponent(normalized);
      if (decoded === normalized) break;
      normalized = decoded;
    }
    normalized = new URL(normalized.replace(/\\/g, '/').replace(/\/+/g, '/'), 'http://localhost').pathname;
  } catch { normalized = '/partners/internal'; }
  if (/^\/(partners|restaurants|hotels|commercial|stories|rewards)\/internal(?:\/|$)/i.test(normalized)
    || /^\/users\/internal\/users\/(?:private-ids|content-access|stats)(?:\/|$)/i.test(normalized)) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not found', statusCode: 404 }));
    return;
  }

  const match = originFor(pathname, env);
  if (!match) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'No gateway route for this path', statusCode: 404 }));
    return;
  }
  // Clients get a generic 502; the variable name and cause stay in the gateway log.
  if (!match.origin) {
    console.error(`[gateway] ${match.envKey} is not set (${req.method} ${pathname})`);
    sendJson(res, 502, 'Bad gateway');
    return;
  }

  let target;
  try {
    target = new URL(`${pathname}${incoming.search}`, `${match.origin}/`);
  } catch {
    console.error(`[gateway] invalid ${match.envKey} (${req.method} ${pathname})`);
    sendJson(res, 502, 'Bad gateway');
    return;
  }

  const isTls = target.protocol === 'https:';
  const transport = isTls ? https : http;
  const headers = copyHeaders(req.headers);
  headers.host = target.host;
  // The person's address for the services' rate limits, like Vercel's `x-real-ip`: Cloudflare's
  // when the request really came through Cloudflare, else the connecting address. What the client
  // sent is replaced. `x-forwarded-for` is overwritten too (as Vercel does): services read its
  // first value, and Cloudflare only appends to whatever the client sent.
  const origin = clientOrigin(req);
  headers['x-real-ip'] = origin.ip;
  headers['x-forwarded-for'] = origin.ip;
  delete headers['x-tripsi-client-ip'];
  if (!origin.viaCloudflare) {
    for (const name of CLOUDFLARE_CLIENT_HEADERS) delete headers[name];
  }
  // Only the gateway writes the viewer geo context; a client-sent one never reaches a service.
  delete headers[VIEWER_GEO_HEADER];
  const geoInput = { req, pathname, searchParams: incoming.searchParams, origin };
  const geoReady = viewerGeo.ready(geoInput);
  if (geoReady) await geoReady;
  const viewerGeoHeader = viewerGeo.headerFor(geoInput);
  if (viewerGeoHeader) headers[VIEWER_GEO_HEADER] = viewerGeoHeader;

  const isStream = STREAM_PATHS.has(pathname);
  const upstreamIdleMs = isStream ? 0 : msFrom(env, 'GATEWAY_UPSTREAM_TIMEOUT_MS', 60_000);

  // A bodiless GET/HEAD that fails on a reused keep-alive socket never reached the service
  // handler, so it is safe to send once more on a fresh socket.
  const retryable =
    (req.method === 'GET' || req.method === 'HEAD') &&
    !req.headers['transfer-encoding'] &&
    (req.headers['content-length'] === undefined || req.headers['content-length'] === '0');

  const send = (attempt) => {
    const proxyReq = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (isTls ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers,
        timeout: upstreamIdleMs,
        agent: isTls ? upstreamAgents.https : upstreamAgents.http,
      },
      (proxyRes) => {
        viewerGeo.observe({ req, pathname, searchParams: incoming.searchParams, statusCode: proxyRes.statusCode });
        const outHeaders = copyHeaders(proxyRes.headers);
        res.writeHead(proxyRes.statusCode || 502, outHeaders);
        proxyRes.pipe(res);
      },
    );

    let timedOut = false;
    proxyReq.on('timeout', () => {
      timedOut = true;
      proxyReq.destroy();
    });

    proxyReq.on('error', (err) => {
      const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
      if (attempt === 0 && retryable && !timedOut && proxyReq.reusedSocket && code === 'ECONNRESET' && !res.headersSent) {
        send(1);
        return;
      }
      console.error(
        `[gateway] upstream ${match.envKey} ${timedOut ? 'timed out' : 'failed'}${code ? ` (${code})` : ''} (${req.method} ${pathname})`,
      );
      if (res.headersSent) {
        res.end();
        return;
      }
      sendJson(res, timedOut ? 504 : 502, timedOut ? 'Gateway timeout' : 'Bad gateway');
    });

    if (attempt === 0) req.pipe(proxyReq);
    else proxyReq.end();
  };

  if (env.GATEWAY_ACCESS_LOG === '1') {
    const startedAt = process.hrtime.bigint();
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
      // Path only: query strings can carry signed URLs or tokens.
      console.log(JSON.stringify({ method: req.method, path: pathname, status: res.statusCode, ms: Math.round(ms), upstream: match.envKey }));
    });
  }

  send(0);
}

export function createGatewayServer(env = process.env) {
  const viewerGeo = createViewerGeo(env);
  const server = http.createServer((req, res) => {
    proxy(req, res, env, viewerGeo).catch((err) => {
      console.error('[gateway] proxy failed', err);
      if (!res.headersSent) sendJson(res, 502, 'Bad gateway');
    });
  });
  // No socket inactivity timeout: the flags SSE stays open. Requests are bounded instead by
  // headers/request timeouts, and upstream calls by GATEWAY_UPSTREAM_TIMEOUT_MS.
  server.timeout = 0;
  // Longer than the idle timeout of the proxy in front (Traefik: 90 s), so the gateway never
  // closes a kept-alive connection the proxy is about to reuse (that race surfaces as 502s).
  server.keepAliveTimeout = msFrom(env, 'GATEWAY_KEEPALIVE_TIMEOUT_MS', 95_000);
  server.headersTimeout = Math.max(msFrom(env, 'GATEWAY_HEADERS_TIMEOUT_MS', 100_000), server.keepAliveTimeout + 1_000);
  server.requestTimeout = msFrom(env, 'GATEWAY_REQUEST_TIMEOUT_MS', 120_000);
  return server;
}

/** Stops accepting connections and lets in-flight requests finish, up to `graceMs`. */
export function shutdownGracefully(server, graceMs = 10_000) {
  return new Promise((resolve) => {
    const force = setTimeout(() => {
      server.closeAllConnections();
      resolve();
    }, graceMs);
    force.unref();
    // Keep-alive connections turn idle after their last response; close them as they do.
    const sweep = setInterval(() => server.closeIdleConnections(), 100);
    sweep.unref();
    server.close(() => {
      clearTimeout(force);
      clearInterval(sweep);
      resolve();
    });
    server.closeIdleConnections();
  });
}

// pm2 (QA) loads this file from its own container, so argv[1] is not the
// script; it exposes the real entry as pm_exec_path. Either path may go through
// a symlink (releases/gateway/current/...), while import.meta.url is resolved.
const entry = process.env.pm_exec_path || process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  const server = createGatewayServer();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Local API gateway listening on http://127.0.0.1:${PORT}`);
  });
  // Containers get SIGTERM on every redeploy; let in-flight requests finish first.
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      console.log(`[gateway] ${signal}: draining connections`);
      shutdownGracefully(server, msFrom(process.env, 'GATEWAY_SHUTDOWN_GRACE_MS', 10_000)).then(() => process.exit(0));
    });
  }
}
