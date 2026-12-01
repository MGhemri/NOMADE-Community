import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {test} from 'node:test';
import {fsWriter} from '../src/doc-applier.mjs';
import {sealWriter} from '../src/doc-writer-contract.mjs';
import {runWriterConformance} from './helpers/writer-conformance.mjs';

runWriterConformance({name: 'fsWriter (fixture tree)', make: async () => {
  const root = await mkdtemp(join(tmpdir(), 'nomade-writer-'));
  const writer = sealWriter(fsWriter(root));
  return {writer, root, cleanup: () => rm(root, {recursive: true, force: true}),
    peek: rel => readFile(join(root, rel)).catch(() => null),
    plantTemp: async (rel, name) => { await mkdir(dirname(join(root, rel)), {recursive: true}); await writeFile(join(root, dirname(rel), name), 'tmp'); },
    tempExists: async (rel, name) => stat(join(root, dirname(rel), name)).then(() => true, () => false)};
}});

test('a symlinked directory inside the tree is refused', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nomade-writer-')), outside = await mkdtemp(join(tmpdir(), 'nomade-outside-'));
  try {
    await mkdir(join(root, '01_Inbox'), {recursive: true}); await symlink(outside, join(root, '01_Inbox/AI_Reports'));
    await assert.rejects(sealWriter(fsWriter(root)).createExclusive('01_Inbox/AI_Reports/p/x-00000001.md', Buffer.from('x'), {tmpName: '.doc-a.tmp'}), /Unsafe/);
  } finally { await rm(root, {recursive: true, force: true}); await rm(outside, {recursive: true, force: true}); }
});

test('sealWriter rejects an incomplete adapter and hides everything beyond the contract', () => {
  assert.throws(() => sealWriter({read() {}, createExclusive() {}}), /cleanTemp/);
  const sealed = sealWriter({read() {}, createExclusive() {}, cleanTemp() {}, patch() { throw Error('must stay unreachable'); }});
  assert.equal(sealed.patch, undefined);
});
