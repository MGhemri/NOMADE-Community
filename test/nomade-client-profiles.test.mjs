import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {clientProfiles, writeClientProfiles} from '../scripts/nomade-client-profiles.mjs';
import {HOME_SESSION_DEFAULT} from '../src/home-session-refresh.mjs';

const origin = 'https://memory.example.org';
const readers = {
  claudeClient: {clientId: 'nomade-home-claude', redirectUri: 'https://claude.ai/api/mcp/auth_callback', activation: 'a'.repeat(32)},
  antigravityClient: {clientId: 'nomade-home-antigravity', redirectUri: 'https://antigravity.google/oauth-callback', activation: 'b'.repeat(32)},
  chatgptClient: {clientId: 'nomade-home-chatgpt', redirectUri: 'https://chatgpt.com/connector/oauth/fixture'}
};

test('profiles are derived from the origin and expose only registered client settings', () => {
  const profiles = clientProfiles({
    origin, ...readers, dbPassword: 'never-share-password', propose: {enabled: true, identities: ['antigravity', 'chatgpt']}
  });
  const chat = profiles.get('chatgpt/connector.json');
  const claude = profiles.get('claude/connector.json');
  const anti = profiles.get('antigravity/mcp_config.json');
  assert.deepEqual(chat.read, {url: origin + '/vault/mcp', transport: 'streamable-http',
    oauth: {clientId: 'nomade-home-chatgpt', redirectUri: readers.chatgptClient.redirectUri, scope: 'mcp:read', pkce: true, issuer: origin}});
  assert.equal(chat.propose.url, origin + '/vault/propose/mcp');
  assert.equal(chat.propose.oauth.clientId, 'nomade-home-chatgpt-proposer');
  assert.equal(chat.propose.oauth.scope, 'mcp:propose');
  assert.equal(claude.propose, undefined);
  assert.equal(anti.mcpServers.nomade_propose.serverUrl, chat.propose.url);
  assert.equal(anti.mcpServers.nomade_read.oauth.clientId, 'nomade-home-antigravity');
  assert.doesNotMatch(JSON.stringify([...profiles]), /activation|never-share-password/);
  assert.throws(() => clientProfiles({origin, claudeClient: readers.claudeClient, propose: {enabled: true}}), /configured readers/);
  assert.throws(() => clientProfiles({origin: origin + '/path', ...readers}), /canonical/);
});

test('export requests offline access only for opted-in reader clients', () => {
  const profiles = clientProfiles({origin, ...readers, sessionRefresh: {chatgpt: HOME_SESSION_DEFAULT}, propose: {enabled: true}});
  const chat = profiles.get('chatgpt/connector.json');
  assert.equal(chat.read.oauth.scope, 'mcp:read openid offline_access');
  assert.equal(chat.propose.oauth.scope, 'mcp:propose');
  assert.equal(profiles.get('claude/connector.json').read.oauth.scope, 'mcp:read');
});

test('native memory ships one connector per configured assistant', () => {
  const profiles=clientProfiles({origin,...readers,agentMemory:true,propose:{enabled:true,identities:['chatgpt','claude','antigravity']}});
  for(const name of ['chatgpt','claude','antigravity']){
    const profile=profiles.get(name+'/connector.json');
    assert.deepEqual(Object.keys(profile),['memory']);
    assert.equal(profile.memory.url,origin+'/vault/mcp');
    assert.equal(profile.memory.oauth.clientId,'nomade-home-'+name+'-memory');
    assert.equal(profile.memory.oauth.scope,'mcp:read mcp:propose openid offline_access');
  }
  assert.deepEqual(Object.keys(profiles.get('antigravity/mcp_config.json').mcpServers),['nomade']);
});

test('a client-only installation exports one pack and cannot overwrite a prior pack', async t => {
  const base = await mkdtemp(join(tmpdir(), 'nomade-client-test-'));
  t.after(() => rm(base, {recursive: true, force: true}));
  const out = join(base, 'profiles');
  const config = {origin, claudeClient: readers.claudeClient};
  assert.equal(await writeClientProfiles(config, out), 1);
  const record = JSON.parse(await readFile(join(out, 'claude', 'connector.json'), 'utf8'));
  assert.equal(record.read.oauth.scope, 'mcp:read');
  await assert.rejects(writeClientProfiles(config, out), {code: 'EEXIST'});
  assert.deepEqual(JSON.parse(await readFile(join(out, 'claude', 'connector.json'), 'utf8')), record);
  await assert.rejects(writeClientProfiles({origin}, join(base, 'none')), /at least one client/);
});
