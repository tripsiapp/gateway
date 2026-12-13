import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { clientOrigin, createGatewayServer, shutdownGracefully } from '../scripts/local-proxy.mjs';

const servers = [];
let gateway;
async function listen(server) {
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}
before(async () => {
  const env = {};
  for (const [name, key] of [['partners', 'PARTNERS_API_ORIGIN'], ['restaurants', 'RESTAURANTS_ORIGIN'], ['hotels', 'HOTELS_ORIGIN'], ['commercial', 'COMMERCIAL_API_ORIGIN'], ['rewards', 'REWARDS_ORIGIN'], ['users', 'USER_MANAGEMENT_ORIGIN']]) {
    env[key] = await listen(http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      res.writeHead(207, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name, method: req.method, url: req.url, auth: req.headers.authorization, body }));
    }));
  }
  gateway = await listen(createGatewayServer(env));
});
after(async () => { await Promise.all(servers.map((server) => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }))); });

for (const vertical of ['partners', 'restaurants', 'hotels', 'commercial', 'rewards']) {
  test(`routes ${vertical} and preserves request and response semantics`, async () => {
    const response = await fetch(`${gateway}/${vertical}/some-id?x=one%20two`, {
      method: 'PATCH', headers: { authorization: 'Bearer test', 'content-type': 'application/json' }, body: '{"title":"New"}',
    });
    assert.equal(response.status, 207);
    assert.deepEqual(await response.json(), { name: vertical, method: 'PATCH', url: `/${vertical}/some-id?x=one%20two`, auth: 'Bearer test', body: '{"title":"New"}' });
  });
  for (const path of [`/${vertical}/internal`, `/${vertical}/internal/`, `/${vertical}//internal/a`, `/${vertical}/%69nternal/a`, `/${vertical}%2finternal/a`, `/${vertical}/%2569nternal/a`, `/${vertical}/INTERNAL/a`]) {
    test(`blocks public access to ${path}`, async () => {
      assert.equal((await fetch(`${gateway}${path}`)).status, 404);
    });
  }
}
test('keeps the private profile lookup off the public gateway', async () => {
  for (const path of ['/users/internal/users/private-ids', '/users/%69nternal/users/private-ids', '/users//internal/users/private-ids', '/users/internal/users/PRIVATE-IDS', '/users/internal/users/content-access', '/users/internal/users/Stats']) {
    assert.equal((await fetch(`${gateway}${path}`)).status, 404);
  }
  assert.equal((await fetch(`${gateway}/users/internal/profiles`)).status, 207);
});
test('does not route /hotelsx to hotels', async () => { assert.equal((await fetch(`${gateway}/hotelsx`)).status, 404); });
test('deployment routes use the same distinct origins and reject internal paths first', () => {
  const { routes } = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url)));
  for (const [prefix, key] of [['partners', 'PARTNERS_API_ORIGIN'], ['restaurants', 'RESTAURANTS_ORIGIN'], ['hotels', 'HOTELS_ORIGIN'], ['commercial', 'COMMERCIAL_API_ORIGIN'], ['rewards', 'REWARDS_ORIGIN'], ['stories', 'STORIES_ORIGIN']]) {
    const route = routes.find((route) => route.dest === '${' + key + '}/' + prefix + '$1');
    assert.ok(route);
    const denied = routes.find((route) => new RegExp(route.src).test(`/${prefix}/internal/query`));
    assert.equal(denied.status, 404);
  }
  const privateLookup = routes.find((route) => route.status === 404 && new RegExp(route.src).test('/users/internal/users/private-ids'));
  assert.ok(privateLookup);
  const encodedLookup = routes.find((route) => route.status === 404 && new RegExp(route.src).test('/users/%69nternal/users/private-ids'));
  assert.ok(encodedLookup);
  for (const path of ['/users/internal/users/content-access', '/users/internal/users/stats']) {
    assert.ok(routes.find((route) => route.status === 404 && new RegExp(route.src).test(path)), path);
  }
  assert.equal(routes.find((route) => route.dest === '${USER_MANAGEMENT_ORIGIN}/users$1')?.src, '^/users(?=/|$)(.*)$');
});
test('sends the person\'s address in x-real-ip and drops the address headers a client makes up', async () => {
  const upstream = await listen(http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ realIp: req.headers['x-real-ip'], clientIp: req.headers['x-tripsi-client-ip'] ?? null }));
  }));
  const proxy = await listen(createGatewayServer({ PARTNERS_API_ORIGIN: upstream }));
  const spoofed = await fetch(`${proxy}/partners/listings/restaurants/r1/coupons`, {
    headers: { 'x-real-ip': '6.6.6.6', 'x-tripsi-client-ip': '6.6.6.6' },
  });
  assert.deepEqual(await spoofed.json(), { realIp: '127.0.0.1', clientIp: null });
  const viaTunnel = await fetch(`${proxy}/partners/listings/restaurants/r1/coupons`, { headers: { 'cf-connecting-ip': '203.0.113.9' } });
  assert.deepEqual(await viaTunnel.json(), { realIp: '203.0.113.9', clientIp: null });
});
test('overwrites x-forwarded-for with the person\'s address so services cannot be fed a made-up first hop', async () => {
  const upstream = await listen(http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ forwardedFor: req.headers['x-forwarded-for'] }));
  }));
  const proxy = await listen(createGatewayServer({ SPOTS_ORIGIN: upstream }));
  // What Cloudflare forwards when a client sends its own header: "<spoofed>, <real>".
  const viaCloudflare = await fetch(`${proxy}/spots/nearby`, {
    headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.9', 'cf-connecting-ip': '203.0.113.9' },
  });
  assert.deepEqual(await viaCloudflare.json(), { forwardedFor: '203.0.113.9' });
  const direct = await fetch(`${proxy}/spots/nearby`, { headers: { 'x-forwarded-for': '6.6.6.6' } });
  assert.deepEqual(await direct.json(), { forwardedFor: '127.0.0.1' });
});
test('answers a missing origin with a generic 502 that names no variable', async () => {
  const proxy = await listen(createGatewayServer({}));
  const response = await fetch(`${proxy}/spots/nearby`);
  assert.equal(response.status, 502);
  const body = await response.text();
  assert.deepEqual(JSON.parse(body), { message: 'Bad gateway', statusCode: 502 });
  assert.doesNotMatch(body, /ORIGIN|ECONN/);
});
test('answers an unreachable upstream with a generic 502 that hides the cause', async () => {
  const closed = http.createServer();
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const { port } = closed.address();
  await new Promise((resolve) => closed.close(resolve));
  const proxy = await listen(createGatewayServer({ SPOTS_ORIGIN: `http://127.0.0.1:${port}` }));
  const response = await fetch(`${proxy}/spots/nearby`);
  assert.equal(response.status, 502);
  const body = await response.text();
  assert.deepEqual(JSON.parse(body), { message: 'Bad gateway', statusCode: 502 });
  assert.doesNotMatch(body, /ORIGIN|ECONN/);
});
test('gives up on a silent upstream with a generic 504', async () => {
  const silent = await listen(http.createServer(() => {}));
  const proxy = await listen(createGatewayServer({ SPOTS_ORIGIN: silent, GATEWAY_UPSTREAM_TIMEOUT_MS: '150' }));
  const response = await fetch(`${proxy}/spots/nearby`);
  assert.equal(response.status, 504);
  assert.deepEqual(await response.json(), { message: 'Gateway timeout', statusCode: 504 });
});
test('keeps the feature-flag stream open past the upstream idle timeout', async () => {
  const stream = await listen(http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders();
    setTimeout(() => res.end('event: snapshot\ndata: {}\n\n'), 400);
  }));
  const proxy = await listen(createGatewayServer({ CONFIG_ORIGIN: stream, GATEWAY_UPSTREAM_TIMEOUT_MS: '150' }));
  const response = await fetch(`${proxy}/config/stream`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'event: snapshot\ndata: {}\n\n');
});
test('bounds requests with header/request timeouts and outlives the proxy keep-alive', () => {
  const server = createGatewayServer({});
  assert.equal(server.timeout, 0);
  assert.equal(server.keepAliveTimeout, 95_000);
  assert.ok(server.headersTimeout > server.keepAliveTimeout);
  assert.equal(server.requestTimeout, 120_000);
  const tuned = createGatewayServer({ GATEWAY_KEEPALIVE_TIMEOUT_MS: '', GATEWAY_REQUEST_TIMEOUT_MS: '30000' });
  assert.equal(tuned.keepAliveTimeout, 95_000);
  assert.equal(tuned.requestTimeout, 30_000);
});
test('drains in-flight requests on shutdown, then closes', async () => {
  const slow = await listen(http.createServer((req, res) => setTimeout(() => { res.writeHead(200); res.end('done'); }, 200)));
  const server = createGatewayServer({ SPOTS_ORIGIN: slow });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const pending = fetch(`http://127.0.0.1:${server.address().port}/spots/nearby`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const startedAt = Date.now();
  await shutdownGracefully(server, 2_000);
  assert.ok(Date.now() - startedAt < 1_000, 'closed once the request finished, not at the grace deadline');
  assert.equal(await (await pending).text(), 'done');
  assert.equal(server.listening, false);
});
test('retries a GET once when the upstream drops a reused keep-alive socket, never a POST', async () => {
  const seen = new WeakMap();
  const upstream = await listen(http.createServer((req, res) => {
    const count = (seen.get(req.socket) ?? 0) + 1;
    seen.set(req.socket, count);
    // The second request on a socket hits it as the service closes it, like an Express idle timeout.
    if (count > 1) { req.socket.destroy(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ method: req.method }));
  }));
  const proxy = await listen(createGatewayServer({ SPOTS_ORIGIN: upstream }));
  assert.equal((await fetch(`${proxy}/spots/a/favorite/me`)).status, 200);
  assert.equal((await fetch(`${proxy}/spots/a/favorite/me`)).status, 200);
  // The pooled socket already served the retried GET; a POST on it is not replayed.
  assert.equal((await fetch(`${proxy}/spots/a/favorite`, { method: 'POST', body: '{}' })).status, 502);
});
test('believes Cloudflare\'s client headers only when the request reached the gateway from Cloudflare', () => {
  const req = (remoteAddress, headers) => ({ socket: { remoteAddress }, headers });
  // Cloudflare tunnel on the same host (QA) or local development.
  assert.deepEqual(clientOrigin(req('127.0.0.1', { 'cf-connecting-ip': '203.0.113.9' })), { ip: '203.0.113.9', viaCloudflare: true });
  // VPS: Cloudflare -> Traefik (private network) -> gateway; Traefik appends the Cloudflare edge address.
  assert.deepEqual(
    clientOrigin(req('::ffff:172.30.0.5', { 'x-forwarded-for': '6.6.6.6, 162.158.10.1', 'cf-connecting-ip': '203.0.113.9' })),
    { ip: '203.0.113.9', viaCloudflare: true },
  );
  // Straight to the origin IP through Traefik: made-up Cloudflare headers are ignored.
  assert.deepEqual(
    clientOrigin(req('172.30.0.5', { 'x-forwarded-for': '198.51.100.7', 'cf-connecting-ip': '1.2.3.4' })),
    { ip: '198.51.100.7', viaCloudflare: false },
  );
  // Straight to the gateway from the Internet.
  assert.deepEqual(clientOrigin(req('198.51.100.7', { 'cf-connecting-ip': '1.2.3.4' })), { ip: '198.51.100.7', viaCloudflare: false });
  // A Cloudflare edge connecting directly, and IPv6 ranges.
  assert.deepEqual(clientOrigin(req('2606:4700::1', { 'cf-connecting-ip': '2001:db8::5' })), { ip: '2001:db8::5', viaCloudflare: true });
  // A header that is not an address is never used.
  assert.deepEqual(clientOrigin(req('104.16.0.1', { 'cf-connecting-ip': 'not-an-ip' })), { ip: '104.16.0.1', viaCloudflare: false });
});
