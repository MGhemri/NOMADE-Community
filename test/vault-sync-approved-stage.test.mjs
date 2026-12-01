import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {projectSanitizedNote, stageApprovedVaultSync} from '../src/vault-sync-pilot.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
const note = '# Common\n';
const oldLocal = 'Password: illustrative-only-previous-value\n';
const newLocal = 'Password: illustrative-only-current-value\n';
const remoteSecret = 'Password: illustrative-remote-value\n';
const noteMeta = (path, content) => ({path, bytes: Buffer.byteLength(content), sha256: sha(content)});

test('approved staging is selective, bidirectional, idempotent and preserves the sources', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'nomade-approval-'));
  const sourceRoot = join(dir, 'original');
  const remoteRoot = join(dir, 'projection');
  const stagingRoot = join(dir, 'staging');
  t.after(() => rm(dir, {recursive: true, force: true}));
  await mkdir(sourceRoot);
  await mkdir(remoteRoot);
  const local = {'return.md': note, 'outward.md': '# Local proposal\n', 'conflict.md': '# Local conflict\n',
    'local-only.md': newLocal, 'missing.md': note, 'unlisted.md': '# Ignore this file\n'};
  const remote = {'return.md': '# Remote edit\n', 'outward.md': note, 'conflict.md': '# Remote conflict\n',
    'local-only.md': projectSanitizedNote(oldLocal).content, 'new.md': '# Approved addition\n',
    'suspect.md': remoteSecret, 'tampered.md': '# Changed export\n'};
  for (const [root, files] of [[sourceRoot, local], [remoteRoot, remote]]) {
    for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);
  }
  const baseline = {approved_commit: 'a'.repeat(40), entries: Object.fromEntries(
    ['return.md', 'outward.md', 'conflict.md', 'missing.md'].map(name =>
      [name, {original_sha256: sha(note), sanitized_sha256: sha(note)}])
  )};
  baseline.entries['local-only.md'] = {original_sha256: sha(oldLocal), sanitized_sha256: sha(remote['local-only.md'])};
  const remoteManifest = {commit: 'b'.repeat(40), notes: Object.entries(remote).map(([name, content]) =>
    noteMeta(name, name === 'tampered.md' ? note : content))};
  const paths = [...new Set([...Object.keys(remote), ...Object.keys(baseline.entries)])];
  const args = {sourceRoot, remoteRoot, stagingRoot, baseline, remoteManifest, paths};
  await assert.rejects(stageApprovedVaultSync({...args, stagingRoot: sourceRoot}), /outside original/);
  await assert.rejects(stageApprovedVaultSync({...args, stagingRoot: remoteRoot}), /Unsafe staging/);
  await assert.rejects(stageApprovedVaultSync({...args, paths: ['../outward.md']}), /Unsafe/);
  await assert.rejects(stageApprovedVaultSync({...args, paths: ['return.md', 'Return.md']}), /duplicate/);
  const first = await stageApprovedVaultSync(args);
  assert.deepEqual(first.counts, {conflict: 1, local_only_no_publish: 1, missing_signal_only: 1,
    inbound_proposed: 2, outbound_proposed: 1, remote_review_required: 1, remote_integrity_blocked: 1});
  assert.deepEqual(await stageApprovedVaultSync({...args, paths: [...paths].reverse()}), first);
  const [packet] = await readdir(stagingRoot);
  assert.deepEqual(await readdir(stagingRoot), ['sync-' + first.id + '.json']);
  const data = await readFile(join(stagingRoot, packet), 'utf8');
  assert.equal(JSON.parse(data).proposals.length, 3);
  assert.ok(!data.includes('unlisted') && !data.includes('illustrative-') && !data.includes('Changed export'));
  for (const [root, files] of [[sourceRoot, local], [remoteRoot, remote]]) {
    assert.deepEqual((await readdir(root)).sort(), Object.keys(files).sort());
    for (const [name, content] of Object.entries(files)) assert.equal(await readFile(join(root, name), 'utf8'), content);
  }
  const alias = join(dir, 'alias');
  await t.test('rejects a staging directory reached through a source alias', async aliasTest => {
    try { await symlink(sourceRoot, alias, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (error) {
      if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
      return aliasTest.skip('This Windows environment cannot create junctions');
    }
    await assert.rejects(stageApprovedVaultSync({...args, stagingRoot: join(alias, 'injected')}), /Unsafe staging/);
  });
  assert.equal(await readFile(join(sourceRoot, 'local-only.md'), 'utf8'), newLocal);
});
