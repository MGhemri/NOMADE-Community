// AUD-01 / AUD-31: the public listener never routes the owner console, the private
// listener routes only the console, and floods are refused before MCP dispatch
// (hence before any token introspection). Fictional identities only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {gunzipSync} from 'node:zlib';
import {homeConnectorIdentity} from '../src/home-connector-identity.mjs';
import {homeAdminIdentity} from '../src/home-admin-wiring.mjs';
import {makeHomeHandlers} from '../src/home-listeners.mjs';
import {makeRateLimiter, parseLimits, DEFAULT_LIMITS} from '../src/rate-limit.mjs';

const identity = homeConnectorIdentity('https://nomade.example.invalid');
const adminIdentity = homeAdminIdentity(identity, 8443);

function request(url, {id = identity, method = 'GET', origin, extra = {}} = {}) {
  const headers = {host: id.host, ...(origin ? {origin} : {}), ...extra};
  const headersDistinct = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, [v]]));
  return {url, method, headers, headersDistinct, rawHeaders: Object.entries(headers).flat(),
    socket: {encrypted: true, servername: id.rpID, localAddress: '127.0.0.1', remoteAddress: '127.0.0.1'}};
}
function response() {
  return {status: null, headers: {}, writeHead(status, h = {}) { this.status = status; Object.assign(this.headers, h); }, end(body) { this.body = body; }};
}
function harness({limit = 1000} = {}) {
  const calls = [];
  const tag = name => (req, res) => { calls.push(name + ' ' + req.url); res.writeHead(200); res.end(); };
  const admin = {handles: url => url.startsWith('/admin'), handle: tag('admin')};
  const h = makeHomeHandlers({identity, adminIdentity, mcp: tag('mcp'), auth: tag('auth'), admin,
    globalLimit: makeRateLimiter({max: limit, windowMs: 1000})});
  const run = (handler, req) => { const res = response(); handler(req, res); return res; };
  return {h, calls, run};
}

test('the public listener never routes the owner console, its scripts or its API', () => {
  const {h, calls, run} = harness();
  for (const p of ['/admin', '/admin/login', '/admin/logout', '/admin/ui/app.js', '/admin/ui/assets/nomade-symbol.png', '/admin/api/overview', '/admin/api/note', '/admin/passkeys/options', '/admin/passkeys/verify']) {
    assert.equal(run(h.publicHandler, request(p)).status, 404, p);
  }
  assert.deepEqual(calls, []);
  assert.equal(run(h.publicHandler, request('/vault/mcp', {method: 'POST'})).status, 200);
  assert.equal(run(h.publicHandler, request('/token')).status, 200);
  assert.equal(run(h.publicHandler, request('/token/introspection')).status, 404);
  assert.deepEqual(calls, ['mcp /vault/mcp', 'auth /token']);
});
test('public stylesheet negotiates gzip with distinct validators; provider marks stay on the console',()=>{
  const {h,run}=harness(), path='/admin/ui/app.css';
  const fetch=extra=>run(h.publicHandler,request(path,{extra}));
  const plain=fetch({'accept-encoding':'*;q=1,gzip;q=0'});
  const gzip=fetch({'accept-encoding':'br,gzip;q=0.8'});
  assert.equal(plain.headers['Content-Encoding'],undefined);
  assert.equal(gzip.headers['Content-Encoding'],'gzip');
  assert.equal(gzip.headers.Vary,'Accept-Encoding');
  assert.notEqual(gzip.headers.ETag,plain.headers.ETag);
  assert.deepEqual(gunzipSync(gzip.body),plain.body);
  assert.equal(fetch({'accept-encoding':'gzip','if-none-match':gzip.headers.ETag}).status,304);
  assert.equal(fetch({'if-none-match':gzip.headers.ETag}).status,200);
  assert.equal(run(h.publicHandler,request('/admin/ui/assets/provider-claude.svg')).status,404);
});

test('public OAuth can download exactly the two presentation assets', () => {
  const {h, calls, run} = harness();
  for (const [path, type] of [
    ['/admin/ui/app.css', 'text/css; charset=utf-8'],
    ['/admin/ui/assets/nomade-access-logo.png', 'image/png']
  ]) {
    for (const method of ['GET', 'HEAD']) {
      const served = run(h.publicHandler, request(path, {method}));
      assert.equal(served.status, 200);
      assert.equal(served.headers['Content-Type'], type);
      assert.equal(served.headers['X-Content-Type-Options'], 'nosniff');
      assert.ok(served.headers['Content-Length'] > 0);
    }
    assert.equal(run(h.publicHandler, request(path, {method: 'POST'})).status, 404);
    assert.equal(run(h.publicHandler, request(path + '?unused')).status, 404);
  }
  assert.deepEqual(calls, []);
});

test('the private listener serves only the console, with its own origin', () => {
  const {h, calls, run} = harness();
  assert.equal(run(h.adminHandler, request('/admin', {id: adminIdentity})).status, 200);
  assert.equal(run(h.adminHandler, request('/admin/api/overview', {id: adminIdentity, origin: adminIdentity.origin})).status, 200);
  // Public host or public origin on the private listener: refused.
  assert.equal(run(h.adminHandler, request('/admin', {id: identity})).status, 403);
  assert.equal(run(h.adminHandler, request('/admin', {id: adminIdentity, origin: identity.origin})).status, 403);
  // MCP and OAuth are never served on the private listener.
  for (const p of ['/vault/mcp', '/token', '/auth']) assert.equal(run(h.adminHandler, request(p, {id: adminIdentity})).status, 404, p);
  assert.deepEqual(calls, ['admin /admin', 'admin /admin/api/overview']);
});

test('a flood is refused with 429 and Retry-After before reaching MCP (no introspection)', () => {
  const {h, calls, run} = harness({limit: 2});
  const statuses = [1, 2, 3, 4].map(() => run(h.publicHandler, request('/vault/mcp', {method: 'POST'})));
  assert.deepEqual(statuses.map(r => r.status), [200, 200, 429, 429]);
  assert.ok(Number(statuses[2].headers['Retry-After']) >= 1);
  assert.equal(calls.length, 2);
  // OAuth is not counted against the MCP limit.
  assert.equal(run(h.publicHandler, request('/token')).status, 200);
});

test('handlers refuse an incomplete wiring', () => {
  const base = {identity, mcp: () => {}, auth: () => {}, globalLimit: makeRateLimiter({max: 1, windowMs: 1000})};
  assert.throws(() => makeHomeHandlers({...base, admin: {handles: () => true, handle: () => {}}}), /private identity/);
  assert.throws(() => makeHomeHandlers({...base, globalLimit: null}), /global limit/);
  assert.equal(makeHomeHandlers(base).adminHandler, null);
});

test('rate limiter: fixed window, per key, bounded keys fail closed, bounded configuration', () => {
  let t = 10_000;
  const l = makeRateLimiter({max: 2, windowMs: 1000, maxKeys: 2, now: () => t});
  assert.deepEqual([l.take('a'), l.take('a'), l.take('a') > 0], [0, 0, true]);
  assert.equal(l.take('b'), 0);
  assert.ok(l.take('c') > 0, 'a third key in the same window is refused');
  t += 1000;
  assert.equal(l.take('a'), 0, 'next window starts fresh');
  assert.deepEqual(parseLimits(undefined), DEFAULT_LIMITS);
  assert.equal(parseLimits({actorPerMinute: 30}).actorPerMinute, 30);
  for (const bad of [null, [], {globalPerSecond: 0}, {actorPerMinute: 1e6}, {other: 1}, {globalPerSecond: '5'}]) assert.throws(() => parseLimits(bad), /limits/);
  for (const bad of [{max: 0, windowMs: 1000}, {max: 1, windowMs: 10}]) assert.throws(() => makeRateLimiter(bad), /rate limit/);
});

test('makeServer refuses an authenticated actor over its limit with 429 and Retry-After', async () => {
  const {createHash, randomBytes} = await import('node:crypto');
  const {makeServer, parseAgents} = await import('../src/server.mjs');
  const token = randomBytes(32).toString('base64url');
  const agents = parseAgents(JSON.stringify([{id: 'reader', sha256: createHash('sha256').update(token).digest('hex'), scopes: ['read']}]));
  let n = 0;
  const seen = [];
  const hosts = new Set();
  const server = makeServer({agents, hosts, limitActor: actor => { seen.push(actor.id); return ++n > 1 ? 7 : 0; }});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const address = '127.0.0.1:' + server.address().port; hosts.add(address);
  try {
    const call = () => fetch('http://' + address + '/api/tools/memory_list', {method: 'POST', headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json'}, body: '{}'});
    const first = await call();
    assert.notEqual(first.status, 429);
    const second = await call();
    assert.equal(second.status, 429);
    assert.equal(second.headers.get('retry-after'), '7');
    const anonymous = await fetch('http://' + address + '/api/tools/memory_list', {method: 'POST', headers: {'content-type': 'application/json'}, body: '{}'});
    assert.equal(anonymous.status, 401, 'the per-actor limit applies after authentication only');
    assert.deepEqual(seen, ['reader', 'reader']);
  } finally { await new Promise(r => server.close(r)); }
  assert.throws(() => makeServer({agents, hosts, limitActor: 'x'}), /actor limiter/);
});

test('the public root opens the owner console at a fixed address, never one taken from the request', () => {
  const {h, calls, run} = harness();
  for (const method of ['GET', 'HEAD']) {
    const res = run(h.publicHandler, request('/', {method}));
    assert.equal(res.status, 302, method);
    assert.equal(res.headers.Location, 'https://nomade.example.invalid:8443/admin');
    assert.equal(res.headers['Cache-Control'], 'no-store');
  }
  assert.equal(run(h.publicHandler, request('/?next=https://evil.example')).headers.Location, 'https://nomade.example.invalid:8443/admin');
  assert.equal(run(h.publicHandler, request('/', {method: 'POST'})).status, 404);
  assert.equal(run(h.publicHandler, request('/admin')).status, 404, 'the console itself is still never routed here');
  assert.equal(run(h.publicHandler, request('/', {id: {...identity, host: 'evil.example'}})).status, 403, 'unknown host refused before any redirect');
  assert.deepEqual(calls, []);
});

test('without an owner console the public root stays a plain refusal', () => {
  const noop = () => {};
  const h = makeHomeHandlers({identity, mcp: noop, auth: noop, globalLimit: makeRateLimiter({max: 10, windowMs: 1000})});
  const res = response();
  h.publicHandler(request('/'), res);
  assert.equal(res.status, 404);
});
