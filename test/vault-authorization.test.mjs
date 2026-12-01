// AUD-03: the runner writes only to a fictional fixture or to the vault the owner
// nominatively authorized; nothing marks the real vault.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmod, mkdtemp, readdir, readFile, rm, writeFile, mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {initVault} from '../scripts/nomade-init-vault.mjs';
import {assertVaultAllowed, parseVaultAuthorization} from '../src/vault-authorization.mjs';
import {runOwnerCycle} from '../src/doc-owner-runner.mjs';

async function setup() {
  const base = await mkdtemp(join(tmpdir(), 'nomade-vault-auth-'));
  const conf = join(base, 'conf'); await mkdir(conf, {mode: 0o700}); await chmod(conf, 0o700);
  const vault = join(base, 'vault');
  const out = await initVault({vault, configDir: conf});
  return {base, conf, vault, ...out};
}

test('a new installation gets an unmarked vault (system guide only) and its nominative authorization', async () => {
  const s = await setup();
  try {
    assert.deepEqual((await readdir(s.vault)).sort(), ['.git', '00_NOMADE', '01_Inbox', 'AGENTS.md']);
    assert.deepEqual(Object.keys(s.policy.projects), []);
    assert.deepEqual(JSON.parse(await readFile(join(s.conf, 'vault-authorization.json'), 'utf8')), {...s.authorization});
    assert.deepEqual(await assertVaultAllowed({vaultRoot: s.vault, authorization: s.authorization}), {kind: 'authorized', vaultId: s.authorization.vaultId});
    await assert.rejects(initVault({vault: s.vault, configDir: s.conf}), /new or empty/);
  } finally { await rm(s.base, {recursive: true, force: true}); }
});

test('another vault, a fixture marker on the authorized vault or a rewritten history are refused', async () => {
  const s = await setup();
  const other = await setup();
  try {
    await assert.rejects(assertVaultAllowed({vaultRoot: other.vault, authorization: s.authorization}), {code: 'VAULT_NOT_AUTHORIZED'});
    await assert.rejects(assertVaultAllowed({vaultRoot: s.vault}), {code: 'NOT_FIXTURE'});
    await writeFile(join(s.vault, '.nomade-fixture'), 'x');
    await assert.rejects(assertVaultAllowed({vaultRoot: s.vault, authorization: s.authorization}), {code: 'VAULT_AMBIGUOUS'});
    await rm(join(s.vault, '.nomade-fixture'));
    // Same path, unrelated history: the anchor is not an ancestor any more.
    await rm(join(s.vault, '.git'), {recursive: true});
    execFileSync('git', ['-C', s.vault, 'init', '-q', '-b', 'main']);
    execFileSync('git', ['-C', s.vault, '-c', 'user.name=X', '-c', 'user.email=x@x.invalid', 'commit', '-q', '--allow-empty', '-m', 'other']);
    await assert.rejects(assertVaultAllowed({vaultRoot: s.vault, authorization: s.authorization}), {code: 'VAULT_LINEAGE'});
    for (const bad of [{}, {vaultId: 'v', root: '/x', anchorCommit: 'a'.repeat(40)}, {...s.authorization, root: 'relative'}, {...s.authorization, extra: 1}])
      assert.throws(() => parseVaultAuthorization(bad), {code: 'VAULT_AUTHORIZATION_INVALID'});
  } finally { await rm(s.base, {recursive: true, force: true}); await rm(other.base, {recursive: true, force: true}); }
});

test('the runner refuses an unauthorized, unmarked vault before any step', async () => {
  const s = await setup();
  try {
    let exported = false;
    await assert.rejects(runOwnerCycle({dirs: {vaultRoot: s.vault, stateDir: join(s.base, 'st'), releasesDir: join(s.base, 'rel'), runnerDir: join(s.base, 'run')},
      policy: s.policy, exportStep: async () => { exported = true; }, makeWriter: async () => null, authorization: {isAgentActive: async () => true}, base: null}), {code: 'NOT_FIXTURE'});
    assert.equal(exported, false);
  } finally { await rm(s.base, {recursive: true, force: true}); }
});
