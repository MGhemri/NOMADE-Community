// The strict public-access check, run against the REAL connector (real MariaDB, real OAuth provider).
import test from 'node:test';
import assert from 'node:assert/strict';
import {checkPublicAccess, describe, isPublicAddress} from '../scripts/nomade-public-check.mjs';
import {enablePublic, exitCodeFor} from '../scripts/nomade-public.mjs';
import {probeHttpsConsole} from '../scripts/nomade-open.mjs';
import {fakeTailscale} from './helpers/fake-tailscale.mjs';
import {realConnectorGate, startRealConnector} from './helpers/real-connector.mjs';

test('addresses of the tailnet and of private networks are never "public"', () => {
  for (const a of ['100.64.0.1', '100.127.255.254', '10.0.0.1', '127.0.0.1', '192.168.1.1', '172.16.0.1', '169.254.1.1', '0.0.0.0', '224.0.0.1']) assert.equal(isPublicAddress(a), false, a);
  for (const a of ['8.8.8.8', '1.1.1.1', '100.63.255.255', '100.128.0.1', '172.32.0.1', '203.0.113.5']) assert.equal(isPublicAddress(a), true, a);
  assert.equal(isPublicAddress('not-an-ip'), false);
});

test('the strict check: passes on the real connector, and never mistakes a wrong answer for success', realConnectorGate, async t => {
  const s = await startRealConnector(t, {claude: true, adminPort: 18478});
  const base = {host: s.host, adminPort: s.adminPort, ca: s.ca, resolve: async () => '127.0.0.1', timeoutMs: 4000};
  const toReal = (port, address) => ({address, port: port === 443 ? s.port : port});

  await t.test('every endpoint gives its expected answer: public', async () => {
    const result = await checkPublicAccess({...base, connect: toReal});
    assert.equal(result.state, 'public', describe(result));
    assert.deepEqual(result.checks.map(c => c.id), ['public-dns', 'root-opens-console', 'mcp-resource-metadata', 'mcp-requires-authorization', 'oauth-discovery', 'console-not-on-public-port', 'console-login']);
  });

  await t.test('a server that answers with the wrong content is "failed", not "public" (regression: any HTTP answer below 500)', async () => {
    // The console port is served by the MCP listener: it answers (404), but it is not the NOMADE console.
    const result = await checkPublicAccess({...base, connect: (port, address) => ({address, port: s.port})});
    assert.equal(result.state, 'failed', describe(result));
    assert.equal(result.checks.find(c => c.id === 'console-login').ok, false);
    // A whole site that answers everything with 403 (here: another host name on the same server).
    const foreign = await checkPublicAccess({...base, host: 'other.example.invalid', connect: toReal});
    assert.equal(foreign.state, 'failed', describe(foreign));
    assert.ok(foreign.checks.filter(c => !c.ok).every(c => c.kind === 'response' || c.id === 'public-dns'));
  });

  await t.test('nothing listening yet is "propagating"; a name that only resolves inside the tailnet too', async () => {
    const closed = await checkPublicAccess({...base, connect: (port, address) => ({address, port: 1})});
    assert.equal(closed.state, 'propagating', describe(closed));
    const magic = await checkPublicAccess({...base, resolve: async () => { throw Object.assign(Error('private'), {code: 'DNS_PRIVATE'}); }, connect: toReal});
    assert.equal(magic.state, 'propagating');
    assert.match(magic.checks[0].detail, /does not resolve publicly/);
    const nxdomain = await checkPublicAccess({...base, resolve: async () => { throw Object.assign(Error('x'), {code: 'ENOTFOUND'}); }});
    assert.equal(nxdomain.state, 'propagating');
  });

  await t.test('an untrusted certificate is a failure, never a success', async () => {
    const result = await checkPublicAccess({...base, ca: undefined, connect: toReal});
    assert.equal(result.state, 'failed', describe(result));
  });
});

test('the whole opening transaction against the real connector: strict verification decides between "public" and rollback', realConnectorGate, async t => {
  const s = await startRealConnector(t, {claude: true, adminPort: 18478});
  const target = {host: s.host, adminPort: s.adminPort};
  const before = () => ({TCP: {[s.adminPort]: {TCPForward: `127.0.0.1:${s.adminPort}`}}, AllowFunnel: {}});
  const probeLocal = () => probeHttpsConsole({host: s.host, connectHost: '127.0.0.1', port: s.adminPort, ca: s.ca});
  const checkWith = connect => () => checkPublicAccess({host: s.host, adminPort: s.adminPort, ca: s.ca, resolve: async () => '127.0.0.1', connect, timeoutMs: 4000});
  const common = fake => ({run: fake.run, confirm: async () => true, probeLocal, log: () => {}, sleep: async () => {}, funnelWaitMs: 0, verifyMs: 1000});

  await t.test('real endpoints answer as expected: public, exit 0, both mappings published', async () => {
    const fake = fakeTailscale({host: s.host, initial: {[s.adminPort]: `127.0.0.1:${s.adminPort}`}});
    const result = await enablePublic(target, {...common(fake), check: checkWith((port, address) => ({address, port: port === 443 ? s.port : port}))});
    assert.deepEqual([result.ok, result.state, exitCodeFor(result)], [true, 'public', 0]);
    assert.ok(fake.state.AllowFunnel[`${s.host}:443`] && fake.state.AllowFunnel[`${s.host}:${s.adminPort}`]);
  });

  await t.test('the address answers, but not as NOMADE: everything is undone and the private console is verified', async () => {
    const fake = fakeTailscale({host: s.host, initial: {[s.adminPort]: `127.0.0.1:${s.adminPort}`}});
    const result = await enablePublic(target, {...common(fake), check: checkWith((port, address) => ({address, port: s.port}))});
    assert.deepEqual([result.ok, result.code, result.exposure, exitCodeFor(result)], [false, 'VERIFY_FAILED', 'none', 1]);
    assert.deepEqual(result.rollback, {restored: true, exposed: false, privateOk: true});
    assert.deepEqual(fake.state, before());
  });

  await t.test('nothing answers yet: published, exposed and clearly "not verified" (exit 4)', async () => {
    const fake = fakeTailscale({host: s.host, initial: {[s.adminPort]: `127.0.0.1:${s.adminPort}`}});
    const result = await enablePublic(target, {...common(fake), check: checkWith((port, address) => ({address, port: 1}))});
    assert.deepEqual([result.ok, result.state, result.verified, exitCodeFor(result)], [true, 'propagating', false, 4]);
  });
});
