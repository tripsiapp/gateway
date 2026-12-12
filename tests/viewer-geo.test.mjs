import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createGatewayServer } from '../scripts/local-proxy.mjs';
import { createViewerGeo, signViewerGeo, verifyViewerGeo, VIEWER_GEO_HEADER } from '../scripts/viewer-geo.mjs';

const KEY = 'test-signing-key';
const BOQUETE = { latitude: 8.78, longitude: -82.44 };
const PANAMA = { latitude: 8.98, longitude: -79.52 };

function clock(start = Date.UTC(2026, 11, 11, 10)) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}
function request(token, extra = {}) {
  return { method: 'GET', headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra } };
}
function feedParams(device, travel, more = {}) {
  const params = new URLSearchParams({ latitude: String(device.latitude), longitude: String(device.longitude), countryCode: 'pa', ...more });
  if (travel) {
    params.set('searchLatitude', String(travel.latitude));
    params.set('searchLongitude', String(travel.longitude));
  }
  return params;
}
const plainOrigin = { ip: '127.0.0.1', viaCloudflare: false };
function contextFor(geo, req, now, origin = plainOrigin) {
  return verifyViewerGeo(geo.headerFor({ req, pathname: '/partners/listing-offers/batch', origin }), KEY, now());
}

test('keeps the device GPS and the Travel mode pin apart, signed for partners routes', () => {
  const c = clock();
  const geo = createViewerGeo({ GATEWAY_CONTEXT_SIGNING_KEY: KEY }, { now: c.now });
  geo.observe({ req: request('t1'), pathname: '/spots/home-feed', searchParams: feedParams(PANAMA, BOQUETE), statusCode: 200 });
  const ctx = contextFor(geo, request('t1'), c.now);
  assert.deepEqual(ctx.devicePoint, { ...PANAMA, observedAt: '2026-12-11T10:00:00.000Z' });
  assert.deepEqual(ctx.travelPoint, { ...BOQUETE, observedAt: '2026-12-11T10:00:00.000Z' });
  assert.equal(ctx.countryCode, 'PA');
  assert.equal(ctx.ipPoint, null);
});

test('a feed without the Travel mode pin clears the previous pin', () => {
  const c = clock();
  const geo = createViewerGeo({ GATEWAY_CONTEXT_SIGNING_KEY: KEY }, { now: c.now });
  geo.observe({ req: request('t1'), pathname: '/restaurants/home-feed', searchParams: feedParams(PANAMA, BOQUETE), statusCode: 200 });
  geo.observe({ req: request('t1'), pathname: '/hotels/home-feed', searchParams: feedParams(PANAMA), statusCode: 200 });
  assert.equal(contextFor(geo, request('t1'), c.now).travelPoint, null);
});

for (const [name, input] of [
  ['map searches', { pathname: '/restaurants/home-feed', searchParams: feedParams(PANAMA, null, { purpose: 'map' }), statusCode: 200 }],
  ['failed responses', { pathname: '/spots/home-feed', searchParams: feedParams(PANAMA), statusCode: 401 }],
  ['other routes such as map tiles', { pathname: '/restaurants/map/tiles/12/1/2', searchParams: feedParams(PANAMA), statusCode: 200 }],
  ['invalid coordinates', { pathname: '/spots/home-feed', searchParams: new URLSearchParams({ latitude: '', longitude: '200' }), statusCode: 200 }],
]) {
  test(`never observes ${name}`, () => {
    const c = clock();
    const geo = createViewerGeo({ GATEWAY_CONTEXT_SIGNING_KEY: KEY }, { now: c.now });
    geo.observe({ req: request('t1'), ...input });
    assert.equal(contextFor(geo, request('t1'), c.now).devicePoint, null);
  });
}

test('forgets the observation after its TTL and never shares it with another token', () => {
  const c = clock();
  const geo = createViewerGeo({ GATEWAY_CONTEXT_SIGNING_KEY: KEY, GATEWAY_AUDIENCE_LOCATION_TTL_MS: '60000' }, { now: c.now });
  geo.observe({ req: request('t1'), pathname: '/spots/home-feed', searchParams: feedParams(PANAMA), statusCode: 200 });
  assert.equal(contextFor(geo, request('t2'), c.now).devicePoint, null);
  assert.equal(contextFor(geo, request(null), c.now).devicePoint, null);
  c.advance(60_001);
  assert.equal(contextFor(geo, request('t1'), c.now).devicePoint, null);
});

test('adds context to partners, unified feed, stories and business posts, and nowhere else', () => {
  const unsigned = createViewerGeo({});
  assert.equal(unsigned.headerFor({ req: request('t1'), pathname: '/partners/coupons/nearby', origin: plainOrigin }), null);
  const c = clock();
  const signed = createViewerGeo({ GATEWAY_CONTEXT_SIGNING_KEY: KEY }, { now: c.now });
  signed.observe({ req: request('t1'), pathname: '/spots/home-feed', searchParams: feedParams(PANAMA, BOQUETE), statusCode: 200 });
  for (const pathname of [
    '/partners/coupons/nearby',
    '/users/feed',
    '/users/feed/feed_abc/comments',
    '/stories',
    '/stories/home',
    '/stories/branch/restaurants/r1',
    '/posts/business',
    '/posts/business/bpost_1',
  ]) {
    const ctx = verifyViewerGeo(signed.headerFor({ req: request('t1'), pathname, origin: plainOrigin }), KEY, c.now());
    assert.ok(ctx, `expected signed viewer geo for ${pathname}`);
    assert.deepEqual(ctx.travelPoint, { ...BOQUETE, observedAt: '2026-12-11T10:00:00.000Z' });
  }
  for (const pathname of ['/spots/home-feed', '/users/me', '/posts/blog', '/stories-other']) {
    assert.equal(signed.headerFor({ req: request('t1'), pathname, origin: plainOrigin }), null, `unexpected geo for ${pathname}`);
  }
});

test('believes the Cloudflare country only when the request came through Cloudflare', () => {
  const c = clock();
  const geo = createViewerGeo({ GATEWAY_CONTEXT_SIGNING_KEY: KEY }, { now: c.now });
  const req = request('t1', { 'cf-ipcountry': 'pa' });
  assert.equal(contextFor(geo, req, c.now, { ip: '1.2.3.4', viaCloudflare: true }).ipCountryCode, 'PA');
  assert.equal(contextFor(geo, req, c.now, { ip: '1.2.3.4', viaCloudflare: false }).ipCountryCode, null);
  assert.equal(contextFor(geo, request('t1', { 'cf-ipcountry': 'T1' }), c.now, { ip: '1.2.3.4', viaCloudflare: true }).ipCountryCode, null);
});

test('rejects tampered, stale and foreign-key contexts', () => {
  const now = Date.now();
  const value = signViewerGeo({ v: 1, iat: now, devicePoint: null }, KEY);
  assert.ok(verifyViewerGeo(value, KEY, now));
  const [body, signature] = value.split('.');
  const forged = Buffer.from(JSON.stringify({ v: 1, iat: now, devicePoint: BOQUETE })).toString('base64url');
  assert.equal(verifyViewerGeo(`${forged}.${signature}`, KEY, now), null);
  assert.equal(verifyViewerGeo(`${body}.${signature}`, 'other-key', now), null);
  assert.equal(verifyViewerGeo(value, KEY, now + 61_000), null);
});

async function settle() {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

test('without GPS keeps the Travel pin only, and a feed with neither clears the observation', () => {
  const c = clock();
  const geo = createViewerGeo({ GATEWAY_CONTEXT_SIGNING_KEY: KEY }, { now: c.now });
  geo.observe({ req: request('t1'), pathname: '/spots/home-feed', searchParams: feedParams(PANAMA), statusCode: 200 });
  const pinOnly = new URLSearchParams({ countryCode: 'PA', searchLatitude: String(BOQUETE.latitude), searchLongitude: String(BOQUETE.longitude) });
  geo.observe({ req: request('t1'), pathname: '/restaurants/home-feed', searchParams: pinOnly, statusCode: 200 });
  let ctx = contextFor(geo, request('t1'), c.now);
  assert.equal(ctx.devicePoint, null);
  assert.deepEqual(ctx.travelPoint, { ...BOQUETE, observedAt: '2026-12-11T10:00:00.000Z' });
  assert.equal(ctx.countryCode, 'PA');

  geo.observe({ req: request('t1'), pathname: '/hotels/home-feed', searchParams: new URLSearchParams(), statusCode: 200 });
  ctx = contextFor(geo, request('t1'), c.now, { ip: '127.0.0.1', viaCloudflare: false });
  assert.equal(ctx.devicePoint, null);
  assert.equal(ctx.travelPoint, null);
  assert.equal(ctx.countryCode, null);
});

test('IP point: off by default, looked up in the background, cached, and empty on failure', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('/9.9.9.9/')) return new Response('{"error":"rate"}', { status: 429 });
    return new Response(JSON.stringify({ loc: '8.7800,-82.4400', region: 'Chiriquí' }), { status: 200 });
  };
  const c = clock();
  const off = createViewerGeo({ GATEWAY_CONTEXT_SIGNING_KEY: KEY, IP_GEO_API_KEY: 'k' }, { now: c.now, fetchImpl });
  assert.equal(contextFor(off, request(null), c.now, { ip: '1.2.3.4', viaCloudflare: true }).ipPoint, null);
  assert.equal(calls.length, 0);

  const geo = createViewerGeo({ GATEWAY_CONTEXT_SIGNING_KEY: KEY, IP_GEO_API_KEY: 'k', GATEWAY_IP_REGION_LOOKUP: '1' }, { now: c.now, fetchImpl });
  const origin = { ip: '1.2.3.4', viaCloudflare: true };
  assert.equal(contextFor(geo, request(null), c.now, origin).ipPoint, null);
  await settle();
  assert.deepEqual(contextFor(geo, request(null), c.now, origin).ipPoint, BOQUETE);
  assert.equal(calls.length, 1);

  assert.equal(contextFor(geo, request(null), c.now, { ip: '9.9.9.9', viaCloudflare: true }).ipPoint, null);
  await settle();
  assert.equal(contextFor(geo, request(null), c.now, { ip: '9.9.9.9', viaCloudflare: true }).ipPoint, null);

  assert.equal(contextFor(geo, request(null), c.now, { ip: '10.0.0.5', viaCloudflare: false }).ipPoint, null);
  assert.equal(calls.length, 2);

  geo.observe({ req: request('t1'), pathname: '/spots/home-feed', searchParams: feedParams(PANAMA), statusCode: 200 });
  assert.equal(contextFor(geo, request('t1'), c.now, origin).ipPoint, null);
});

const servers = [];
async function listen(server) {
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}
after(async () => { await Promise.all(servers.map((server) => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }))); });

test('gateway: a feed response feeds the context partners-api receives, and a client-made context is dropped', async () => {
  const upstream = await listen(http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ geo: req.headers[VIEWER_GEO_HEADER] ?? null }));
  }));
  const proxy = await listen(createGatewayServer({ PARTNERS_API_ORIGIN: upstream, SPOTS_ORIGIN: upstream, GATEWAY_CONTEXT_SIGNING_KEY: KEY }));
  const auth = { authorization: 'Bearer token-a' };

  const feed = await fetch(`${proxy}/spots/home-feed?${feedParams(PANAMA, BOQUETE)}`, { headers: { ...auth, [VIEWER_GEO_HEADER]: 'forged' } });
  assert.equal((await feed.json()).geo, null);

  const offers = await fetch(`${proxy}/partners/listing-offers/batch`, { method: 'POST', headers: { ...auth, [VIEWER_GEO_HEADER]: 'forged' } });
  const ctx = verifyViewerGeo((await offers.json()).geo, KEY);
  assert.deepEqual({ ...ctx.devicePoint, observedAt: undefined }, { ...PANAMA, observedAt: undefined });
  assert.deepEqual({ ...ctx.travelPoint, observedAt: undefined }, { ...BOQUETE, observedAt: undefined });

  const unsigned = await listen(createGatewayServer({ PARTNERS_API_ORIGIN: upstream }));
  const stripped = await fetch(`${unsigned}/partners/coupons/nearby`, { headers: { [VIEWER_GEO_HEADER]: 'forged' } });
  assert.equal((await stripped.json()).geo, null);
});

test('home feed without GPS: waits for the IP point and signs only the IP context', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ loc: '8.7800,-82.4400' }), { status: 200 });
  const c = clock();
  const geo = createViewerGeo({ GATEWAY_CONTEXT_SIGNING_KEY: KEY, IP_GEO_API_KEY: 'k', GATEWAY_IP_REGION_LOOKUP: '1' }, { now: c.now, fetchImpl });
  const origin = { ip: '1.2.3.4', viaCloudflare: true };
  const req = request('t1', { 'cf-ipcountry': 'PA' });
  // An earlier GPS feed must not leak into a feed sent without GPS.
  geo.observe({ req, pathname: '/spots/home-feed', searchParams: feedParams(PANAMA), statusCode: 200 });
  const input = { req, pathname: '/spots/home-feed', searchParams: new URLSearchParams({ limitPerSection: '12' }), origin };
  const wait = geo.ready(input);
  assert.ok(wait);
  await wait;
  assert.equal(geo.ready(input), null);
  const ctx = verifyViewerGeo(geo.headerFor(input), KEY, c.now());
  assert.deepEqual(ctx.ipPoint, BOQUETE);
  assert.equal(ctx.devicePoint, null);
  assert.equal(ctx.travelPoint, null);
  assert.equal(ctx.countryCode, 'PA');

  const withGps = { ...input, searchParams: feedParams(PANAMA) };
  assert.equal(geo.ready(withGps), null);
  assert.equal(geo.headerFor(withGps), null);
});
