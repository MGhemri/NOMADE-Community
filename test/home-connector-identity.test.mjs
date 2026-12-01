import assert from 'node:assert/strict';
import {test} from 'node:test';
import {acceptsHomeConnectorRequest, antigravityClientId, claudeClientId, homeConnectorIdentity, parseAntigravityHomeClient, parseChatGptHomeClient, parseClaudeHomeClient} from '../src/home-connector-identity.mjs';

const home = homeConnectorIdentity('https://nomade.example.org');

test('Home connector derives a stable canonical HTTPS identity', () => {
  assert.equal(home.host, 'nomade.example.org');
  assert.equal(home.rpID, home.host);
  assert.equal(home.resource, 'https://nomade.example.org/vault/mcp');
  for (const origin of ['http://nomade.example.org', 'https://nomade.example.org:443', 'https://nomade.example.org:8443',
    'https://nomade.example.org/', 'https://nomade.example.org/vault/mcp', 'https://127.0.0.1', 'https://nomade-home.test']) {
    assert.throws(() => homeConnectorIdentity(origin));
  }
});

test('Home requires a distinct client and an exact ChatGPT callback', () => {
  const client = {clientId: 'nomade-home-chatgpt', redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect'};
  assert.equal(parseChatGptHomeClient(undefined), null);
  assert.deepEqual(parseChatGptHomeClient(client).scopes, ['mcp:read']);
  assert.throws(() => parseChatGptHomeClient({...client, redirectUri: client.redirectUri + '?extra=1'}));
  assert.throws(() => parseChatGptHomeClient({...client, redirectUri: client.redirectUri.replace('chatgpt.com', 'chatgpt.com.example.org')}));
  assert.throws(() => parseChatGptHomeClient({...client, clientId: 'obs-hub-chatgpt'}));
});

test('Home requires an exact Claude client, callback and separate activation', () => {
  const client = {clientId: claudeClientId, redirectUri: 'https://claude.ai/api/mcp/auth_callback', activation: 'a'.repeat(32)};
  assert.equal(parseClaudeHomeClient(undefined), null);
  assert.deepEqual(parseClaudeHomeClient(client).scopes, ['mcp:read']);
  assert.throws(() => parseClaudeHomeClient({...client, clientId: 'wrong-id'}));
  assert.throws(() => parseClaudeHomeClient({...client, redirectUri: 'https://evil.invalid/callback'}));
  assert.throws(() => parseClaudeHomeClient({...client, activation: 'short'}));
  assert.throws(() => parseClaudeHomeClient({...client, activation: 'g'.repeat(32)}));
});

test('Home requires an exact Antigravity client, callback and separate activation', () => {
  const client = {clientId: antigravityClientId, redirectUri: 'https://antigravity.google/oauth-callback', activation: 'b'.repeat(32)};
  assert.equal(parseAntigravityHomeClient(undefined), null);
  assert.deepEqual(parseAntigravityHomeClient(client).scopes, ['mcp:read']);
  assert.throws(() => parseAntigravityHomeClient({...client, clientId: 'wrong-id'}));
  assert.throws(() => parseAntigravityHomeClient({...client, redirectUri: 'https://evil.invalid/callback'}));
  assert.throws(() => parseAntigravityHomeClient({...client, activation: 'short'}));
  assert.throws(() => parseAntigravityHomeClient({...client, activation: 'z'.repeat(32)}));
});

test('Home connector accepts end-to-end TLS on loopback without proxy authority', () => {
  const socket = {encrypted: true, servername: home.rpID, localAddress: '127.0.0.1', remoteAddress: '127.0.0.1'};
  const headers = {host: home.host, origin: home.origin};
  const request = {socket, headers, headersDistinct: {host: [home.host], origin: [home.origin]}};
  assert.ok(acceptsHomeConnectorRequest(request, home));
  for (const badSocket of [{encrypted: false}, {servername: 'another.example.org'}, {remoteAddress: '192.0.2.10'}]) {
    assert.equal(acceptsHomeConnectorRequest({...request, socket: {...socket, ...badSocket}}, home), false);
  }
  for (const badHeaders of [{host: 'another.example.org'}, {origin: 'https://another.example.org'},
    {forwarded: 'proto=https'}, {'x-forwarded-proto': 'https'}, {'tailscale-user-login': 'synthetic'}]) {
    assert.equal(acceptsHomeConnectorRequest({...request, headers: {...headers, ...badHeaders}}, home), false);
  }
  assert.equal(acceptsHomeConnectorRequest({...request, headersDistinct: {host: [home.host, home.host]}}, home), false);
});
