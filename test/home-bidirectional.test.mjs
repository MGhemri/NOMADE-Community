import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmod, mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {HOME_PROPOSERS, homeProposeConfig, requireHomeProposer} from '../src/home-propose-profile.mjs';
import {realVaultPreflight} from '../src/doc-real-vault-preflight.mjs';

const cloud = {clientId: 'nomade-home-chatgpt', redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect'};
const claude = {clientId: 'nomade-home-claude', redirectUri: 'https://claude.ai/api/mcp/auth_callback', activation: '1'.repeat(32)};
const anti = {clientId: 'nomade-home-antigravity', redirectUri: 'https://antigravity.google/oauth-callback', activation: '2'.repeat(32)};
const base = {enabled: true, store: 'mariadb', documentaryConsent: 'a'.repeat(64), policyVersion: 'p1', maxDrafts: 5};
const documentary = {consent: 'a'.repeat(64)};

test('three independent proposal identities: own client, own consent, no reader widening, disabled unless listed', () => {
  const one = homeProposeConfig({propose: base}, cloud, documentary);
  assert.deepEqual(one.proposers.map(p => p.who), ['chatgpt'], 'default: ChatGPT only, nothing else is enabled');
  const all = homeProposeConfig({propose: {...base, identities: ['chatgpt', 'claude', 'antigravity']}}, cloud, documentary, {claude, antigravity: anti});
  const consents = ['chatgpt', 'claude', 'antigravity'].map(w => all.consentFor('a'.repeat(64), w));
  assert.equal(new Set(consents).size, 3, 'one consent per identity');
  assert.equal(consents[0], one.consent, 'the ChatGPT consent is unchanged');
  assert.notEqual(consents[1], 'a'.repeat(64));
  assert.throws(() => homeProposeConfig({propose: {...base, identities: ['claude']}}, cloud, documentary), /identities/, 'Claude proposals need the Claude reader identity configured');
  assert.throws(() => homeProposeConfig({propose: {...base, identities: ['chatgpt', 'chatgpt']}}, cloud, documentary), /identities/);
  assert.throws(() => homeProposeConfig({propose: {...base, identities: ['other']}}, cloud, documentary), /identities/);
  const actor = w => ({id: HOME_PROPOSERS[w].agent, clientId: HOME_PROPOSERS[w].client, scopes: ['propose']});
  requireHomeProposer(actor('claude'), all);
  assert.throws(() => requireHomeProposer(actor('claude'), one), {status: 403}, 'an identity that is not enabled is refused');
  assert.throws(() => requireHomeProposer({id: 'home-preview-claude-reader', clientId: 'nomade-home-claude', scopes: ['read']}, all), {status: 403}, 'a reader is never a proposer');
  assert.throws(() => requireHomeProposer({...actor('claude'), clientId: HOME_PROPOSERS.antigravity.client}, all), {status: 403}, 'agent and client must match');
});

test('real-vault preflight is read-only, reports blockers, and never lifts the fixture guard', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nomade-preflight-'));
  try {
    const d = n => join(root, n);
    for (const n of ['vault', 'export', 'state', 'runner', 'rel']) await mkdir(d(n), {mode: 0o700});
    const git = (...a) => execFileSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@invalid', '-C', d('vault'), ...a], {encoding: 'utf8'});
    git('init', '-q'); await writeFile(join(d('vault'), 'a.md'), 'x'); git('add', '-A'); git('commit', '-q', '-m', 'c'); git('tag', 'rollback');
    await writeFile(d('policy.json'), JSON.stringify({schema_version: 1, version: 'p1', revoked_agents: [], agents: {'home-preview-claude-proposer': {projects: ['p'], max_per_day: 10, max_bytes_per_day: 1000}},
      projects: {p: {reports_dir: '01_Inbox/AI_Reports/p/'}}, publication: {projects: ['p'], retain_per_project: 5}}));
    const cfg = {vault: d('vault'), export_dir: d('export'), state_dir: d('state'), runner_dir: d('runner'), releases_dir: d('rel'), policy: d('policy.json'), backup_ref: 'rollback', writer: 'obsidian-mcp', authorization: {grants: {}}};
    const bad = await realVaultPreflight(cfg);
    assert.equal(bad.ready, false); assert.equal(bad.real, true);
    assert.ok(bad.checks.find(c => c.name.startsWith('Home gets a tree-only mirror')).ok === false, 'missing mirror is a blocker');
    assert.match(bad.guard, /guard untouched/);
    await writeFile(join(d('vault'), 'dirty.md'), 'y');
    assert.equal((await realVaultPreflight(cfg)).checks.find(c => c.name.startsWith('vault is a Git')).ok, false, 'uncommitted changes block');
    await rm(join(d('vault'), 'dirty.md'));
    await chmod(d('export'), 0o755);
    assert.equal((await realVaultPreflight(cfg)).checks.find(c => c.name.startsWith('export/state')).ok, false, 'permissive dirs block');
    assert.equal((await realVaultPreflight({...cfg, writer: 'fs'})).checks.find(c => c.name.startsWith('writer')).ok, false, 'no fs writer on a real vault');
    assert.equal((await realVaultPreflight({...cfg, backup_ref: 'missing'})).checks.find(c => c.name.startsWith('rollback')).ok, false, 'no rollback point, no go');
    assert.equal(execFileSync('git', ['-C', d('vault'), 'status', '--porcelain'], {encoding: 'utf8'}), '', 'the preflight wrote nothing');
  } finally { await rm(root, {recursive: true, force: true}); }
});
