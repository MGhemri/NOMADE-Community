import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {publishInitial} from '../scripts/nomade-publish-initial.mjs';
import {DocJournal} from '../src/doc-journal.mjs';
import {runOwnerCycle} from '../src/doc-owner-runner.mjs';
import {buildSnapshotCandidate, gitReference} from '../src/doc-publish.mjs';
import {documentaryConfig, documentaryReader} from '../src/home-documentary-profile.mjs';
import {openHomeContextGateway} from '../src/home-context-gateway.mjs';
import {HOME_PROPOSERS} from '../src/home-propose-profile.mjs';
import {parseProjectInit, projectInit} from '../src/project-init.mjs';

test('initial content shares the canonical creation note and accepts legacy notes', () => {
  const base = {project_id: 'atelier-fixture', name: 'Atelier fictif', objective: 'Qualifier une lampe.'};
  const old = projectInit(base);
  assert.deepEqual(parseProjectInit(old.target, old.content), old);
  const initial = projectInit({...base, summary: 'Prototype prêt.', blockers: ['Mesure indisponible.'], next_actions: ['Mesurer la température.']});
  assert.deepEqual(parseProjectInit(initial.target, initial.content), initial);
  assert.throws(() => parseProjectInit(initial.target, initial.content.replace('- [ ] ', '* [ ] ')), /Invalid project creation note/);
  assert.throws(() => projectInit({...base, next_actions: ['Action\n## Autre section']}), /Invalid initial project content/);
});

test('a creation grant publishes the first project, only once, into the map and Context index', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'nomade-project-init-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const vault = join(dir, 'vault'), exportDir = join(dir, 'export'), stateDir = join(dir, 'applicator'),
    releasesDir = join(dir, 'releases'), runnerDir = join(dir, 'runner'), indexDirectory = join(dir, 'index');
  for (const path of [vault, exportDir, indexDirectory]) await mkdir(path, {mode: 0o700});
  await writeFile(join(vault, '.nomade-fixture'), 'fictional\n');
  await writeFile(join(vault, 'Bienvenue.md'), '# Mémoire fictive\n');
  await Promise.all(Array.from({length: 98}, (_, i) => writeFile(join(vault, `fixture-${i}.md`), `# Note fictive ${i}\n`)));
  const git = (...args) => execFileSync('git', ['-C', vault, '-c', 'core.autocrlf=false', '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.invalid', ...args], {encoding: 'utf8'}).trim();
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('add', '-A');
  git('commit', '-qm', 'Empty project catalogue');
  const seed = await publishInitial({vault, outDir: releasesDir, profileFile: join(dir, 'documentary.json')});
  const owner = HOME_PROPOSERS.chatgpt, blocked = HOME_PROPOSERS.claude;
  const objective = 'Qualifier le prototype de lampe couleur ambre.';
  const specs = [
    [blocked, projectInit({project_id: 'project-blocked', name: 'Refus fictif', objective})],
    [owner, projectInit({project_id: 'atelier-fixture', name: 'Atelier fictif', objective,
      summary: 'Le premier essai reste à qualifier.', blockers: ['Le capteur ambre est absent.'],
      next_actions: ['Mesurer la température en charge.']})],
    [owner, projectInit({project_id: 'atelier-doublon', name: 'ATELIER FICTIF', objective})],
    [owner, projectInit({project_id: 'invalid-label', name: '/home/example/invalid', objective})],
    [owner, projectInit({project_id: 'project-overflow', name: 'Dépassement fictif', objective})]
  ];
  const proposals = await Promise.all(specs.map(async ([author, spec], index) => {
    const proposal_id = randomUUID(), exported_file = proposal_id + '--' + spec.target.split('/').at(-1);
    await writeFile(join(exportDir, exported_file), spec.content);
    return {seq: index + 1, proposal_id, author_agent: author.agent, oauth_client_id: author.client,
      target_path: spec.target, base_commit_sha: seed.commit, bytes: Buffer.byteLength(spec.content), exported_file,
      sha256: createHash('sha256').update(spec.content).digest('hex'), grant_ref: 'a'.repeat(64), consent_ref: 'b'.repeat(64)};
  }));
  const policy = {schema_version: 1, version: 'seed', agents: {}, projects: {}, publication: {projects: [], retain_per_project: 10},
    project_creation: {agents: [owner.agent], max_per_day: 2}};
  const cycle = () => runOwnerCycle({dirs: {vaultRoot: vault, exportDir, stateDir, releasesDir, runnerDir}, policy,
    base: {dir: seed.root, pin: seed}, exportStep: () => writeFile(join(exportDir, 'export-manifest.json'), JSON.stringify({proposals})),
    authorization: {requiresGrantProof: true, isAgentActive: async () => true}});
  const first = await cycle();
  assert.equal(first.status, 'prepared');
  assert.equal(first.applied, 1);
  assert.equal((await cycle()).status, 'no_change');
  const events = await new DocJournal(stateDir).read();
  assert.ok(events.some(event => event.proposal_id === proposals[0].proposal_id && event.reason === 'project_creation_not_allowed'));
  assert.ok(events.some(event => event.proposal_id === proposals[2].proposal_id && event.reason === 'project_already_exists'));
  assert.ok(events.some(event => event.proposal_id === proposals[3].proposal_id && event.reason === 'project_map_invalid_or_full'));
  assert.ok(events.some(event => event.proposal_id === proposals[4].proposal_id && event.reason === 'project_snapshot_full'));
  assert.match(git('show', 'HEAD:02_Projets/atelier-fixture.md'), /prototype de lampe/);
  const root = join(releasesDir, first.commit);
  const profile = documentaryConfig({documentary: {root, ...first.pin, activation: 'c'.repeat(32)}},
    {clientId: 'nomade-home-chatgpt', redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect'});
  const reader = {id: documentaryReader, clientId: 'nomade-home-chatgpt', scopes: ['read']};
  const gateway = await openHomeContextGateway({
    profile, readProfile: async () => profile, indexDirectory, serviceOwnership: false, authenticateRequest: async () => reader
  });
  const actor = await gateway.authenticateRequest({});
  const n0 = await gateway.memory.call(actor, 'vault_bootstrap_memory', {mode: 'project_map'});
  assert.deepEqual(n0.projects.map(p => p.id), ['atelier-fixture']);
  const note = await gateway.memory.call(actor, 'vault_read_note', {path: n0.projects[0].notes[0]});
  assert.match(JSON.stringify(note), /Mesurer la température en charge/);
  const resume = await gateway.memory.call(actor, 'project_resume', {project_id: 'atelier-fixture', question: 'Quel est le but ?', budget: 2000});
  assert.match(JSON.stringify(resume), /prototype de lampe/);
  const servedPolicy = JSON.parse(await readFile(join(root, 'mcp-policy.json'), 'utf8'));
  assert.ok(servedPolicy.nrp.receipts.some(receipt => receipt.proposal_id === proposals[1].proposal_id && receipt.state === 'published'));

  const hidden = '02_Projets/atelier-fixture.md';
  const ownerPolicy = JSON.stringify({...servedPolicy, withheld_paths: [hidden]});
  await writeFile(join(root, 'mcp-policy.json'), ownerPolicy);
  git('commit', '--allow-empty', '-qm', 'Owner approved successor');
  const commit = git('rev-parse', 'HEAD');
  const outDir = join(releasesDir, commit);
  await buildSnapshotCandidate({baseDir: root, basePin: {...first.pin, policySha256: createHash('sha256').update(ownerPolicy).digest('hex')},
    vaultRoot: vault, stateDir, outDir, policy, reference: gitReference({repoDir: vault, commit})});
  const after = JSON.parse(await readFile(join(outDir, 'mcp-policy.json'), 'utf8'));
  assert.deepEqual(after.withheld_paths, [hidden]);
  assert.equal(after.nrp.receipts.find(receipt => receipt.proposal_id === proposals[1].proposal_id).state, 'applied');
});
