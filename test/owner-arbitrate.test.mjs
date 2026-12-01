// PR-06c-2 — owner tool: arbitrations and attested moves written only to the owner's private
// state, validated before any write. Fictional data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {arbitrate} from '../scripts/nomade-owner-arbitrate.mjs';
import {readOwnerRecords} from '../src/owner-records.mjs';
import {projectSanitizedNote} from '../src/home-documentary-source.mjs';

const v = n => String(n).repeat(16);
const clock = () => '2026-11-14T09:00:00Z';

test('keep, value and move are recorded in the private state; anything invalid writes nothing', async t => {
  const base = await mkdtemp(join(tmpdir(), 'nomade-arbitrate-'));
  t.after(() => rm(base, {recursive: true, force: true}));
  const state = join(base, 'state'), vault = join(base, 'vault');
  await mkdir(state, {mode: 0o700}); await chmod(state, 0o700);
  await mkdir(join(vault, 'Projets'), {recursive: true});
  await writeFile(join(vault, 'Projets/Nouveau.md'), '# Nouveau\n\nContenu.\n');
  await arbitrate({stateDir: state, command: 'keep', project: 'atelier-demo', key: 'stockage', versions: `${v(1)},${v(2)}`, keep: v(2), clock});
  await arbitrate({stateDir: state, command: 'value', project: 'atelier-demo', key: 'auth', versions: v(3), text: 'OAuth + passkeys', clock});
  await arbitrate({stateDir: state, command: 'move', from: 'Projets/Ancien.md', to: 'Projets/Nouveau.md', vault, clock});
  const r = await readOwnerRecords(state);
  assert.deepEqual(r.arbitrations.map(a => [a.key, a.decision]), [['stockage', 'keep'], ['auth', 'value']]);
  assert.equal(r.moves[0].sha256, projectSanitizedNote('# Nouveau\n\nContenu.\n', {redactInfrastructure: false}).sha256, 'hash of the note as served');
  assert.equal((await stat(join(state, 'owner-records.json'))).mode & 0o777, 0o600);
  const before = await readFile(join(state, 'owner-records.json'), 'utf8');
  for (const bad of [{command: 'keep', project: 'atelier-demo', key: 'k', versions: v(1), keep: v(2)}, {command: 'value', project: 'atelier-demo', key: 'k', versions: v(1)},
    {command: 'keep', project: 'Bad Project', key: 'k', versions: v(1), keep: v(1)}, {command: 'move', from: 'a.md', to: 'Projets/Absent.md', vault}, {command: 'unknown'}]) {
    await assert.rejects(arbitrate({stateDir: state, clock, ...bad}), undefined, JSON.stringify(bad));
  }
  assert.equal(await readFile(join(state, 'owner-records.json'), 'utf8'), before, 'nothing written on refusal');
  assert.deepEqual(await arbitrate({stateDir: state, command: 'list'}), r);
  // A shared (non-private) state directory is refused.
  const open = join(base, 'open'); await mkdir(open, {mode: 0o755}); await chmod(open, 0o755);
  await assert.rejects(arbitrate({stateDir: open, command: 'keep', project: 'atelier-demo', key: 'k', versions: v(1), keep: v(1), clock}));
});

test('a move is attested only with both perimeters proven (staging), or carried forward when already attested', async () => {
  const {attestMoves} = await import('../src/owner-records.mjs');
  const m = (from, to) => ({from, to, sha256: '0'.repeat(64), at: '2026-11-14T09:00:00Z'});
  const moves = [m('A.md', 'B.md'), m('Retenu.md', 'B.md'), m('Jamais.md', 'B.md'), m('A.md', 'Absent.md'), m('Encore.md', 'B.md')];
  const out = attestMoves(moves, {previousServed: new Set(['A.md', 'Encore.md']), served: new Set(['B.md', 'Encore.md'])});
  assert.deepEqual(out.map(x => x.from + '>' + x.to), ['A.md>B.md'], 'old served before, new served now, old gone now');
  // Later generation: A.md is no longer served anywhere, the earlier attestation carries the move.
  assert.deepEqual(attestMoves(moves, {previousServed: new Set(['B.md']), previousAttested: out, served: new Set(['B.md'])}).map(x => x.from), ['A.md']);
  assert.deepEqual(attestMoves([], {previousServed: new Set(), served: new Set()}), []);
});
