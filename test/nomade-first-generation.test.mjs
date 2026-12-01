// A new installation can serve its empty memory: vault -> first generation built by the
// runner's publication chain -> pinned profile accepted by Home, zero project.
import test from 'node:test';
import assert from 'node:assert/strict';
import {chmod, mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {initVault} from '../scripts/nomade-init-vault.mjs';
import {publishInitial} from '../scripts/nomade-publish-initial.mjs';
import {documentaryConfig} from '../src/home-documentary-profile.mjs';
import {openHomeLocalVaultSnapshot} from '../src/home-local-vault.mjs';

test('empty vault -> first generation -> profile Home accepts, with zero project', async () => {
  const base = await mkdtemp(join(tmpdir(), 'nomade-first-gen-'));
  try {
    const conf = join(base, 'conf'); await mkdir(conf, {mode: 0o700}); await chmod(conf, 0o700);
    await initVault({vault: join(base, 'vault'), configDir: conf});
    const profile = await publishInitial({vault: join(base, 'vault'), outDir: join(base, 'gen'), profileFile: join(conf, 'documentary.json')});
    const opened = await openHomeLocalVaultSnapshot(profile.root, {pin: profile});
    assert.ok(opened);
    const cloud = {clientId: 'nomade-home-chatgpt', redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect'};
    const doc = documentaryConfig({documentary: profile}, cloud);
    assert.match(doc.consent, /^[a-f0-9]{64}$/);
    await assert.rejects(publishInitial({vault: join(base, 'vault'), outDir: join(base, 'gen2'), profileFile: join(conf, 'documentary.json')}), /EEXIST/);
    await assert.rejects(publishInitial({vault: join(base, 'vault'), outDir: join(base, 'gen'), profileFile: join(conf, 'other.json')}), /EEXIST/, 'an existing generation is never rewritten');
  } finally { await rm(base, {recursive: true, force: true}); }
});
