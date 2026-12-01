import {test} from 'node:test';
import assert from 'node:assert/strict';
import {acceptsHomeFixtureRequest, homeFixtureIdentity} from '../src/home-fixture-identity.mjs';

const home = homeFixtureIdentity('https://nomade-home.test:18443');

test('Home fixture binds issuer, audience and RP ID to one explicit test origin', () => {
  assert.equal(home.port, 18443);
  assert.equal(home.rpID, 'nomade-home.test');
  assert.equal(home.host, 'nomade-home.test:18443');
  assert.equal(home.resource, 'https://nomade-home.test:18443/vault/mcp');
  for (const origin of [
    'http://nomade-home.test:18443', 'https://other-host.invalid:18443', 'https://nomade-home.test',
    'https://nomade-home.test:18443/', 'https://nomade-home.test:18443?x=1'
  ]) assert.throws(() => homeFixtureIdentity(origin), /fixture HTTPS origin/);
});

test('Home fixture accepts direct loopback TLS with exact authority only', () => {
  const valid = {socket: {encrypted: true, localAddress: '127.0.0.1', remoteAddress: '127.0.0.1'}, headers: {host: home.host}};
  assert.equal(acceptsHomeFixtureRequest(valid, home), true);
  for (const socket of [{encrypted: false}, {remoteAddress: '192.0.2.1'}, {localAddress: '192.0.2.2'}]) {
    assert.equal(acceptsHomeFixtureRequest({...valid, socket: {...valid.socket, ...socket}}, home), false);
  }
  for (const headers of [{host: home.rpID}, {origin: 'https://other-home.test:18443'},
    {forwarded: 'proto=https'}, {'x-forwarded-proto': 'https'}]) {
    assert.equal(acceptsHomeFixtureRequest({...valid, headers: {...valid.headers, ...headers}}, home), false);
  }
});
