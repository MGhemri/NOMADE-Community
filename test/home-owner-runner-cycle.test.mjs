import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {runOwnerCycle, writeHomeActivation, homeServedActivation} from '../src/doc-owner-runner.mjs';
import {FIXTURE_MARKER} from '../src/doc-writer-obsidian-mcp.mjs';
import {buildProposal, renderReportNote, validateReport} from '../src/doc-report.mjs';
import {DocJournal} from '../src/doc-journal.mjs';

const sha = buf => createHash('sha256').update(buf).digest('hex');
const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', '-c', 'core.autocrlf=false', '-C', dir, ...args], {encoding: 'utf8'}).trim();

const CHAT = 'chatgpt-vault-proposer';
const BASE_PROJECT = 'atelier-lumen';

const report = (over = {}) => ({
  schema_version: 1, project_id: BASE_PROJECT, mission: 'MSN-FICTIF-01', revision: 1, at: '2026-11-30T09:00:00Z',
  source_ref: 'fixture://rapport', summary: 'Le prototype de lampe fonctionne.', completed: ['Banc de test assemblé'],
  decisions: ['Filtre retenu : ambre'], blockers: [], next_actions: ['Mesurer la lueur du verre'], references: ['fixture://pr/1'], ...over
});

const policy = () => ({
  schema_version: 1, version: 'p1', revoked_agents: [],
  agents: {[CHAT]: {projects: [BASE_PROJECT], max_per_day: 5, max_bytes_per_day: 100000}},
  projects: {[BASE_PROJECT]: {reports_dir: `01_Inbox/AI_Reports/${BASE_PROJECT}/`}},
  publication: {projects: [BASE_PROJECT], retain_per_project: 10}
});

async function makeFixtureWorkspace() {
  const root = await mkdtemp(join(tmpdir(), 'nomade-runner-cycle-'));
  const dirs = {
    root,
    vaultRoot: join(root, 'vault'),
    stateDir: join(root, 'state'),
    exportDir: join(root, 'export'),
    releasesDir: join(root, 'releases'),
    runnerDir: join(root, 'runner'),
    snap0: join(root, 'snap0')
  };
  for (const d of Object.values(dirs)) await mkdir(d, {recursive: true, mode: 0o700});

  // Base snapshot files
  const notes = {
    '02_Projets/Atelier-Lumen.md': '# Atelier Lumen\n\n## État\n\nDémarrage fictif.\n',
    'Private/Infrastructure.md': '# Infra fictive\n'
  };
  const entries = [];
  for (const [p, t] of Object.entries(notes)) {
    const full = join(dirs.snap0, 'notes', p);
    await mkdir(join(full, '..'), {recursive: true, mode: 0o700});
    await writeFile(full, t, 'utf8');
    entries.push({path: p, sha256: sha(Buffer.from(t, 'utf8')), bytes: Buffer.byteLength(t, 'utf8')});
  }

  // Init git repo in vault with base note
  git(dirs.vaultRoot, 'init', '-q');
  await mkdir(join(dirs.vaultRoot, '02_Projets'), {recursive: true, mode: 0o700});
  await writeFile(join(dirs.vaultRoot, '02_Projets/Atelier-Lumen.md'), notes['02_Projets/Atelier-Lumen.md'], 'utf8');
  await mkdir(join(dirs.vaultRoot, 'Private'), {recursive: true, mode: 0o700});
  await writeFile(join(dirs.vaultRoot, 'Private/Infrastructure.md'), notes['Private/Infrastructure.md'], 'utf8');
  git(dirs.vaultRoot, 'add', '-A');
  git(dirs.vaultRoot, 'commit', '-q', '-m', 'Initial base commit');
  const commit = git(dirs.vaultRoot, 'rev-parse', 'HEAD');

  const files = {
    'manifest.json': {commit, notes: entries},
    'project-map.json': {schema_version: 1, approved_commit: commit, projects: [{id: BASE_PROJECT, name: 'Atelier Lumen', notes: ['02_Projets/Atelier-Lumen.md']}]},
    'mcp-policy.json': {approved_commit: commit, root_tree: '0'.repeat(40), withheld_paths: ['Private/Infrastructure.md']}
  };
  const pin = {commit};
  for (const [n, d] of Object.entries(files)) {
    const s = JSON.stringify(d);
    await writeFile(join(dirs.snap0, n), s, 'utf8');
    pin[{'manifest.json': 'manifestSha256', 'project-map.json': 'projectMapSha256', 'mcp-policy.json': 'policySha256'}[n]] = sha(Buffer.from(s, 'utf8'));
  }
  await writeFile(join(dirs.snap0, 'READY'), commit + '\n', 'utf8');

  return {dirs, pin, commit};
}

test('runOwnerCycle: NOT_FIXTURE guard, démarrage à vide -> no_change, proposition -> active, puis à vide -> no_change, et reprise de pending', async () => {
  const {dirs, pin, commit: baseCommit} = await makeFixtureWorkspace();
  const authorization = {isAgentActive: async () => true};
  const exportItems = [];
  const exportStep = async () => {
    await mkdir(dirs.exportDir, {recursive: true, mode: 0o700});
    const proposals = [];
    for (const [i, it] of exportItems.entries()) {
      const id = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
      const raw = Buffer.from(it.content, 'utf8');
      const filename = `${id}--${it.target_path.split('/').at(-1)}`;
      await writeFile(join(dirs.exportDir, filename), raw, {mode: 0o600});
      proposals.push({
        seq: i + 1, proposal_id: id, author_agent: it.agent, target_path: it.target_path,
        base_commit_sha: baseCommit, bytes: raw.length, sha256: sha(raw), exported_file: filename
      });
    }
    await writeFile(join(dirs.exportDir, 'export-manifest.json'), JSON.stringify({count: proposals.length, proposals}), {mode: 0o600});
  };

  const servedState = {activation: 'init-activation-00000000000000000'};
  const reload = async ({candidateDir, pin: cPin}) => {
    servedState.activation = 'act-' + sha(Buffer.from(cPin.commit)).slice(0, 28);
    return {activation: servedState.activation};
  };
  const confirm = {
    served: async () => servedState.activation,
    timeoutMs: 1000,
    intervalMs: 50
  };

  const cycle = (over = {}) => runOwnerCycle({
    dirs,
    policy: policy(),
    exportStep,
    authorization,
    base: {dir: dirs.snap0, pin},
    reload,
    confirm,
    ...over
  });

  try {
    // 1. Guard NOT_FIXTURE: vault root without fixture marker is refused
    await assert.rejects(cycle(), {code: 'NOT_FIXTURE'});

    // Create marker
    await writeFile(join(dirs.vaultRoot, FIXTURE_MARKER), 'fictional\n', 'utf8');

    // 2. Démarrage à vide: no runner-state.json, no proposals, HEAD equals base commit
    // Must return status: 'no_change' without attempting to commit or build identical candidate
    const c0 = await cycle();
    assert.equal(c0.status, 'no_change');
    assert.equal(c0.applied, 0);
    assert.equal(git(dirs.vaultRoot, 'rev-parse', 'HEAD'), baseCommit);

    // With state.sources === null && ids.length === 0, runner-state.json remains unwritten, preserving the served anchor
    const stateFile = join(dirs.runnerDir, 'runner-state.json');
    assert.equal(await readFile(stateFile, 'utf8').catch(() => null), null);
    const events0 = await new DocJournal(dirs.runnerDir).read();
    assert.ok(events0.some(e => e.type === 'cycle_completed' && e.skipped === 'no_change'));

    // 3. Vraie proposition -> génération active
    const r = validateReport(report());
    exportItems.push({
      agent: CHAT,
      content: renderReportNote(r, {agent: CHAT}),
      target_path: buildProposal(r, {agent: CHAT, baseCommit}).target_path
    });

    const c1 = await cycle();
    assert.equal(c1.status, 'active');
    assert.equal(c1.applied, 1);
    assert.notEqual(c1.commit, baseCommit);
    assert.equal(git(dirs.vaultRoot, 'rev-parse', 'HEAD'), c1.commit);

    const state1 = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.notEqual(state1.sources, sha(Buffer.from('')));
    assert.equal(state1.last.commit, c1.commit);
    assert.equal(state1.last.activation, c1.activation);
    assert.equal(state1.pending, null);

    // 4. Cycle à vide: no new proposals -> no_change
    exportItems.length = 0; // nothing new
    const c2 = await cycle();
    assert.equal(c2.status, 'no_change');
    assert.equal(c2.applied, 0);
    assert.equal(git(dirs.vaultRoot, 'rev-parse', 'HEAD'), c1.commit);

    // 5. Reprise d'un pending
    // Simulate crash after reload order was requested but before confirm finished
    const fakeActivation = 'pending-act-00000000000000000000';
    servedState.activation = fakeActivation; // runtime serves it
    await writeFile(stateFile, JSON.stringify({
      ...state1,
      pending: {
        commit: c1.commit,
        candidate: join(dirs.releasesDir, c1.commit),
        pin: c1.pin,
        activation: fakeActivation,
        at: new Date().toISOString()
      }
    }), 'utf8');

    const c3 = await cycle();
    assert.equal(c3.status, 'no_change');
    const state3 = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.equal(state3.pending, null);
    assert.equal(state3.last.activation, fakeActivation);
  } finally {
    await rm(dirs.root, {recursive: true, force: true});
  }
});

test('runOwnerCycle on a REAL vault nominatively authorized (no fixture marker): report applied, committed and published', async () => {
  const {dirs, pin, commit: baseCommit} = await makeFixtureWorkspace();
  const {realpath} = await import('node:fs/promises');
  const vaultAuthorization = {vaultId: 'vault-0123456789ab', root: await realpath(dirs.vaultRoot), anchorCommit: baseCommit};
  const exportItems = [];
  const exportStep = async () => {
    const proposals = [];
    for (const [i, it] of exportItems.entries()) {
      const id = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
      const raw = Buffer.from(it.content, 'utf8');
      const filename = `${id}--${it.target_path.split('/').at(-1)}`;
      await writeFile(join(dirs.exportDir, filename), raw, {mode: 0o600});
      proposals.push({seq: i + 1, proposal_id: id, author_agent: it.agent, target_path: it.target_path, base_commit_sha: baseCommit, bytes: raw.length, sha256: sha(raw), exported_file: filename});
    }
    await writeFile(join(dirs.exportDir, 'export-manifest.json'), JSON.stringify({count: proposals.length, proposals}), {mode: 0o600});
  };
  const served = {activation: 'init-activation-00000000000000000'};
  const cycle = (over = {}) => runOwnerCycle({dirs, policy: policy(), exportStep, authorization: {isAgentActive: async () => true}, base: {dir: dirs.snap0, pin},
    reload: async ({pin: p}) => { served.activation = 'act-' + sha(Buffer.from(p.commit)).slice(0, 28); return {activation: served.activation}; },
    confirm: {served: async () => served.activation, timeoutMs: 1000, intervalMs: 50}, vaultAuthorization, ...over});
  try {
    await assert.rejects(cycle({vaultAuthorization: null}), {code: 'NOT_FIXTURE'}, 'without the authorization the real vault is refused');
    await assert.rejects(cycle({vaultAuthorization: {...vaultAuthorization, root: dirs.stateDir}}), {code: 'VAULT_NOT_AUTHORIZED'});
    const r = validateReport(report());
    exportItems.push({agent: CHAT, content: renderReportNote(r, {agent: CHAT}), target_path: buildProposal(r, {agent: CHAT, baseCommit}).target_path});
    const c1 = await cycle();
    assert.equal(c1.status, 'active');
    assert.equal(c1.applied, 1);
    assert.equal(git(dirs.vaultRoot, 'rev-parse', 'HEAD'), c1.commit);
    const tracked = git(dirs.vaultRoot, 'ls-files');
    assert.match(tracked, /^01_Inbox\/AI_Reports\/atelier-lumen\/rpt-atelier-lumen-/m, 'the report is created under the authorized reports dir');
    assert.doesNotMatch(tracked, /\.nomade-fixture/, 'nothing marks the real vault');
    assert.equal((await cycle()).status, 'no_change');
  } finally { await rm(dirs.root, {recursive: true, force: true}); }
});
