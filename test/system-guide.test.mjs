// EX-47 / Q16-Q17: a new installation ships one system project « NOMADE — Guide & Documentation »
// (the official guide of the installed version) and zero user project. The guide is served,
// indexed by Context Engine with provenance, read-only for agents, and an update restores it
// without losing a local edit.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {initVault, DEFAULT_GUIDE, productVersion} from '../scripts/nomade-init-vault.mjs';
import {publishInitial} from '../scripts/nomade-publish-initial.mjs';
import {updateGuide} from '../scripts/nomade-update-guide.mjs';
import {SYSTEM_PATH_PREFIX, SYSTEM_PROJECT_ID, validateProjectMap} from '../src/project-map.mjs';
import {validatePolicy} from '../src/doc-applier.mjs';
import {PROPOSAL_ROOT, REPORTS_ROOT} from '../src/doc-report.mjs';
import {GUIDE_DIR, GUIDE_MANIFEST} from '../src/system-guide.mjs';
import {ApprovedVaultMemory} from '../src/approved-vault-memory.mjs';
import {makeAdminApi} from '../src/admin-api.mjs';
import {ContextEngine, ContextTools, memorySource} from '../packages/nomade-context/index.mjs';
import {openHomeLocalVaultSnapshot} from '../src/home-local-vault.mjs';

const reader = {id: 'reader', scopes: ['read']};
const git = (vault, ...a) => execFileSync('git', ['-C', vault, ...a], {encoding: 'utf8'});

async function install() {
  const base = await mkdtemp(join(tmpdir(), 'nomade-guide-'));
  const conf = join(base, 'conf'); await mkdir(conf, {mode: 0o700}); await chmod(conf, 0o700);
  const vault = join(base, 'vault');
  await initVault({vault, configDir: conf});
  const profile = await publishInitial({vault, outDir: join(base, 'gen'), profileFile: join(conf, 'documentary.json')});
  const map = JSON.parse(await readFile(join(profile.root, 'project-map.json'), 'utf8'));
  const files = {};
  for (const n of JSON.parse(await readFile(join(profile.root, 'manifest.json'), 'utf8')).notes) files[n.path] = await readFile(join(profile.root, 'notes', n.path), 'utf8');
  return {base, conf, vault, profile, map, files};
}

test('Q16: a new installation serves the guide as the only (system) project, indexed with provenance', async () => {
  const s = await install();
  try {
    const guidePages = (await readdir(DEFAULT_GUIDE)).filter(n => n.endsWith('.md'));
    assert.deepEqual(Object.keys(s.files).filter(p => p.startsWith(GUIDE_DIR)).length, guidePages.length, 'every guide page is in the vault');
    assert.equal(s.map.projects.length, 1);
    const [guide] = s.map.projects;
    assert.equal(guide.id, SYSTEM_PROJECT_ID); assert.equal(guide.kind, 'system');
    assert.deepEqual(guide.notes.slice(0, 2), [GUIDE_DIR + 'en-index.md', GUIDE_DIR + 'index.md']);
    assert.match(s.files[GUIDE_DIR + 'en-index.md'], /Connect an assistant/);
    assert.match(s.files[GUIDE_DIR + 'index.md'], /Connecter une IA/);
    const manifest = JSON.parse(await readFile(join(s.vault, GUIDE_MANIFEST), 'utf8'));
    assert.equal(manifest.version, await productVersion());

    // N0: zero user project, the guide is announced as read-only documentation.
    // The real pinned snapshot Home serves (same reader as app-home-connector).
    const {reader: served, projectMap} = await openHomeLocalVaultSnapshot(s.profile.root, {pin: s.profile});
    const memory = new ApprovedVaultMemory(served, {projectMap, readerIds: ['reader']});
    const n0 = await memory.call(reader, 'vault_bootstrap_memory', {mode: 'project_map'});
    assert.match(n0.notice, /No project is registered yet/);
    assert.match(n0.notice, /nomade-guide/);

    // Console: system badge data, zero user project.
    const projects = await makeAdminApi({pool: {query: async () => []}, reader: served, projectMap, environment: 'home'}).projects();
    assert.equal(projects.user_projects, 0);
    assert.deepEqual(projects.projects.map(p => p.kind), ['system']);

    // Context Engine: a user question is answered from the guide, with the source path.
    const engine = new ContextEngine({source: memorySource(s.files, s.profile.commit), projectMap: s.map, framing: 'text-only'});
    await engine.refresh();
    const tools = new ContextTools(engine, {authorize: () => () => true});
    const resume = await tools.call(reader, 'project_resume', {project_id: SYSTEM_PROJECT_ID, question: 'Comment sauvegarder et restaurer mon installation ?', budget: 1500});
    const text = JSON.stringify(resume);
    assert.match(text, /00_NOMADE\/Guide\/[a-z-]+\.md/, 'provenance points into the guide');
    assert.match(text, /sauvegarde/i);
    // Plan acceptance: « comment révoquer un agent ? » is answered from the guide, with provenance.
    const revoke = await tools.call(reader, 'project_resume', {project_id: SYSTEM_PROJECT_ID, question: 'Comment révoquer un agent ?', budget: 1500});
    const revocationSource = revoke.search?.sources.find(source => source.path === GUIDE_DIR + 'connecter-une-ia.md' && source.heading === 'Révoquer');
    assert.ok(revocationSource, 'the bounded response points to the revocation section');
    const instructions = JSON.stringify(await tools.call(reader, 'project_read_section', {id:revocationSource.id}));
    assert.match(instructions, /Connecter les assistants/);
    assert.match(instructions, /nomade-owner-grants/);
    const found = await tools.call(reader, 'project_search_sections', {query: 'connecter une IA'});
    assert.equal(found.sources[0].path, GUIDE_DIR + 'connecter-une-ia.md', 'the right guide page ranks first, with its path');
  } finally { await rm(s.base, {recursive: true, force: true}); }
});

test('Q17: the guide is protected — reserved id and path, no deposit target, no policy project', () => {
  const commit = 'a'.repeat(40);
  const notes = new Set([GUIDE_DIR + 'index.md', 'Projets/x.md']);
  const map = projects => ({schema_version: 1, approved_commit: commit, projects});
  assert.throws(() => validateProjectMap(map([{id: 'mon-projet', name: 'X', notes: [GUIDE_DIR + 'index.md']}]), notes, commit), /system note/);
  assert.throws(() => validateProjectMap(map([{id: SYSTEM_PROJECT_ID, name: 'Imposteur', notes: []}]), notes, commit), /Reserved system project/);
  assert.throws(() => validateProjectMap(map([{id: 'autre', name: 'X', kind: 'system', notes: []}]), notes, commit), /Reserved system project/);
  assert.throws(() => validateProjectMap(map([{id: 'autre', name: 'X', kind: 'admin', notes: []}]), notes, commit), /Invalid project kind/);
  const user = validateProjectMap(map([{id: 'mon-projet', name: 'X', notes: ['Projets/x.md']}]), notes, commit);
  assert.equal(user.projects[0].kind, undefined, 'user projects keep the existing shape');
  assert.throws(() => validatePolicy({schema_version: 1, version: 'v', agents: {}, projects: {[SYSTEM_PROJECT_ID]: {reports_dir: REPORTS_ROOT + 'guide/'}}}), /reserved system project/);
  for (const root of [PROPOSAL_ROOT, REPORTS_ROOT]) assert.ok(!root.startsWith(SYSTEM_PATH_PREFIX), 'agents can only deposit outside the guide');
});

test('Q17: an update restores the official guide and keeps every local edit in the inbox', async () => {
  const s = await install();
  try {
    await writeFile(join(s.vault, GUIDE_DIR, 'index.md'), '# Modifié localement\n');
    await writeFile(join(s.vault, GUIDE_DIR, 'mes-notes.md'), '# Notes perso\n');
    const r1 = await updateGuide({vault: s.vault});
    assert.deepEqual(r1.preserved.map(p => p.split('/').at(-1)).sort(), ['index.md', 'mes-notes.md']);
    assert.ok(r1.preserved.every(p => p.startsWith('01_Inbox/Guide-modifications/')));
    assert.equal(await readFile(join(s.vault, GUIDE_DIR, 'index.md'), 'utf8'), await readFile(join(DEFAULT_GUIDE, 'index.md'), 'utf8'));
    assert.equal(await readFile(join(s.vault, r1.preserved.find(p => p.endsWith('index.md'))), 'utf8'), '# Modifié localement\n');
    assert.equal(git(s.vault, 'status', '--porcelain'), '', 'the refresh is committed');

    // A newer guide replaces pages and drops removed ones; an unchanged guide is a no-op.
    const next = join(s.base, 'guide-next'); await cp(DEFAULT_GUIDE, next, {recursive: true});
    await writeFile(join(next, 'index.md'), '# Guide v.next\n'); await rm(join(next, 'depannage.md'));
    const head = git(s.vault, 'rev-parse', 'HEAD');
    const r2 = await updateGuide({vault: s.vault, guide: next});
    assert.deepEqual(r2.preserved, []);
    assert.deepEqual(r2.updated.sort(), ['depannage.md', 'index.md']);
    assert.notEqual(git(s.vault, 'rev-parse', 'HEAD'), head);
    const r3 = await updateGuide({vault: s.vault, guide: next});
    assert.deepEqual([r3.updated, r3.preserved], [[], []]);
  } finally { await rm(s.base, {recursive: true, force: true}); }
});
