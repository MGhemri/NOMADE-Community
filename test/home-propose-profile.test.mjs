import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resolve} from 'node:path';
import {documentaryConfig, documentaryReader, requireDocumentaryReader} from '../src/home-documentary-profile.mjs';
import {HOME_PROPOSE_TOOLS, HOME_PROPOSER_AGENT, HOME_PROPOSER_CLIENT, assertDisjointCatalogue, homeProposeConfig, requireHomeProposer} from '../src/home-propose-profile.mjs';
import {PROPOSER_IDENTITIES} from '../src/doc-applier.mjs';

const cloud = {clientId: 'nomade-home-chatgpt', redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect'};
const pins = {root: resolve('nomade-snap'), commit: 'a'.repeat(40), activation: 'b'.repeat(32), manifestSha256: '1'.repeat(64), projectMapSha256: '2'.repeat(64), policySha256: '3'.repeat(64)};
const doc = documentaryConfig({documentary: pins}, cloud);
const good = () => ({propose: {enabled: true, store: 'mariadb', documentaryConsent: doc.consent, policyVersion: 'p1', maxDrafts: 50}});

test('Home proposals are absent unless an exact, enabled, consent-bound profile is given', () => {
  assert.equal(homeProposeConfig({}, cloud, doc), null);
  const p = homeProposeConfig(good(), cloud, doc);
  assert.deepEqual([p.client, p.agent, p.scopes, p.tools], [HOME_PROPOSER_CLIENT, HOME_PROPOSER_AGENT, ['mcp:propose'], HOME_PROPOSE_TOOLS]);
  assert.ok(Object.isFrozen(p) && Object.isFrozen(p.scopes));
  const bad = (patch, why) => assert.throws(() => homeProposeConfig({propose: {...good().propose, ...patch}}, cloud, doc), /Home proposal/, why);
  bad({enabled: false}, 'disabled'); bad({enabled: 'true'}, 'type'); bad({store: 'file'}, 'durable store required');
  bad({documentaryConsent: 'c'.repeat(64)}, 'other snapshot'); bad({maxDrafts: 251}, 'quota'); bad({maxDrafts: 0}, 'quota'); bad({policyVersion: '../x'}, 'version');
  bad({extra: 1}, 'unknown key');
  assert.throws(() => homeProposeConfig(good(), cloud, null), /does not match/);
  assert.throws(() => homeProposeConfig(good(), {...cloud, clientId: 'other'}, doc), /Home proposal/);
  assert.throws(() => homeProposeConfig({...good(), sessionRefresh: true}, cloud, doc), /Home proposal/);
});

test('proposer consent is distinct from the reader consent and changes with the approved snapshot or policy', () => {
  const a = homeProposeConfig(good(), cloud, doc);
  assert.notEqual(a.consent, doc.consent);
  assert.notEqual(homeProposeConfig({propose: {...good().propose, policyVersion: 'p2'}}, cloud, doc).consent, a.consent);
  assert.notEqual(homeProposeConfig({propose: {...good().propose, maxDrafts: 10}}, cloud, doc).consent, a.consent);
});

test('reader and proposer actors never cross over, and the catalogues stay disjoint', () => {
  const p = homeProposeConfig(good(), cloud, doc);
  const reader = {id: documentaryReader, clientId: 'nomade-home-chatgpt', scopes: ['read']};
  const proposer = {id: HOME_PROPOSER_AGENT, clientId: HOME_PROPOSER_CLIENT, scopes: ['propose']};
  requireDocumentaryReader(reader, doc); requireHomeProposer(proposer, p);
  assert.throws(() => requireDocumentaryReader(proposer, doc), {status: 403});
  for (const actor of [reader, {...proposer, scopes: ['read', 'propose']}, {...proposer, clientId: 'nomade-home-chatgpt'}, {...proposer, id: 'chatgpt-vault-proposer'}])
    assert.throws(() => requireHomeProposer(actor, p), {status: 403});
  assert.throws(() => requireHomeProposer(proposer, null), {status: 403}, 'profile off = refused');
  assert.throws(() => assertDisjointCatalogue(['vault_search', 'vault_propose_note']), /must not expose/);
  assertDisjointCatalogue(['vault_search', 'vault_read_note', 'vault_bootstrap_memory']);
});

test('readers and proposers can be configured without a ChatGPT client', () => {
  const claude = {clientId: 'nomade-home-claude', redirectUri: 'https://claude.ai/api/mcp/auth_callback', activation: '1'.repeat(32)};
  const profile = documentaryConfig({documentary: pins}, null, claude);
  assert.match(profile.consent, /^[a-f0-9]{64}$/);
  assert.equal(profile.chatgptConsent, undefined);
  assert.notEqual(profile.consent, profile.claudeConsent);
  assert.throws(() => requireDocumentaryReader({id: documentaryReader, clientId: cloud.clientId, scopes: ['read']}, profile), {status: 403});
  const propose = {...good().propose, documentaryConsent: profile.consent};
  assert.throws(() => homeProposeConfig({propose}, null, profile, {claude}), /identities/);
  const enabled = homeProposeConfig({propose: {...propose, identities: ['claude']}}, null, profile, {claude});
  assert.deepEqual(enabled.proposers.map(p => p.who), ['claude']);
  assert.equal(enabled.consent, enabled.consentFor(profile.consent, 'claude'));
});

test('the Home identity is known to the proposal journal and the applicator under exactly its own client', () => {
  assert.equal(PROPOSER_IDENTITIES[HOME_PROPOSER_AGENT], HOME_PROPOSER_CLIENT);
  assert.notEqual(HOME_PROPOSER_AGENT, 'chatgpt-vault-proposer');
});
