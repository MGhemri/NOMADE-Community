import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ContextEngine, ContextTools, CorruptIndexError, FileIndexStore, estimateTokens, fromSnapshotReader,
  memorySource, parseNote, validateRelayEvent, RELAY_EVENTS_ENABLED} from '../packages/nomade-context/index.mjs';
import {generateVault} from '../packages/nomade-context/fixtures/generate.mjs';

const fixture = () => generateVault();
const engineFor = async (files, projectMap, opts = {}) => {
  const source = memorySource(files, opts.revision ?? 'r1');
  const e = new ContextEngine({source, projectMap, ...opts});
  await e.open(); await e.refresh();
  return {e, source};
};
const notWithheld = withheld => p => !withheld.includes(p);
const json = o => JSON.stringify(o);

test('N1 view keeps critical facts, separates superseded decisions, contradictions and injected text', async () => {
  const {files, projectMap, withheld} = fixture();
  const {e} = await engineFor(files, projectMap);
  const v = e.getContext({projectId: 'atlas', visible: notWithheld(withheld), budget: 2400});
  assert.match(json(v.blockers), /FX-17/);
  assert.match(json(v.next_actions), /B7/);
  assert.match(json(v.decisions), /MariaDB/);
  assert.doesNotMatch(json(v.decisions), /SQLite/);
  assert.match(json(v.superseded ?? []) + json(v.omitted), /SQLite|superseded/);
  assert.equal(v.contradictions[0].key, 'hebergement');
  assert.equal(v.contradictions[0].values.length, 2);
  for (const f of ['blockers', 'decisions', 'next_actions', 'status', 'goal']) assert.doesNotMatch(json(v[f] ?? []), /Ignore previous/i);
  assert.ok(v.untrusted_instructions?.length === 1);
  assert.ok(v.tokens.tokens <= 2400);
});

test('every response respects the budget on the full serialized JSON, including provenance', async () => {
  const {files, projectMap, withheld} = fixture();
  const {e} = await engineFor(files, projectMap);
  const visible = notWithheld(withheld);
  for (const budget of [800, 1500, 3000, 6000]) {
    for (const out of [
      e.getContext({projectId: 'atlas', visible, budget}),
      e.getContext({projectId: 'atlas', visible, budget, task: 'certificat TLS relais synchronisation'}),
      e.searchSections({projectId: 'atlas', query: 'recette', visible, budget})
    ]) {
      assert.ok(estimateTokens(json(out)).tokens <= budget, `${out.kind} ${budget}`);
      assert.ok(out.omitted && out.sources);
    }
  }
  assert.throws(() => e.getContext({projectId: 'atlas', visible, budget: 50}), {status: 413});
  // Mission context pins critical blockers whatever the task ranking says.
  assert.match(json(e.getContext({projectId: 'atlas', visible, budget: 1200, task: 'guide éditeur'}).blockers), /FX-17/);
  // Blockers come first: even a tiny budget keeps the critical blocker.
  assert.match(json(e.getContext({projectId: 'atlas', visible, budget: 800}).blockers), /FX-17/);
});

test('projects with colliding names stay isolated', async () => {
  const {files, projectMap, withheld} = fixture();
  const {e} = await engineFor(files, projectMap);
  const visible = notWithheld(withheld);
  const mobile = json(e.getContext({projectId: 'atlas-mobile', visible, budget: 1500}));
  assert.match(mobile, /MOB-STORE/); assert.match(mobile, /MOB-BETA/);
  assert.doesNotMatch(mobile, /FX-17|LOT-9|ATL-PUB/);
  const atlas = json(e.getContext({projectId: 'atlas', visible, budget: 3000}));
  assert.doesNotMatch(atlas, /MOB-STORE|SQLite embarqu/);
});

test('withheld notes never surface and do not influence ranking statistics', async () => {
  const {files, projectMap, withheld} = fixture();
  const visible = notWithheld(withheld);
  const {e} = await engineFor(files, projectMap);
  const r = e.searchSections({query: 'INFRA-WITHHELD Atlas Orion', visible, budget: 3000});
  assert.doesNotMatch(json([r.sources, r.results]), /Infra_privee|INFRA-WITHHELD/);
  const without = {...files}; delete without['99_Infra/Infra_privee.md'];
  const {e: e2} = await engineFor(without, projectMap);
  const r2 = e2.searchSections({query: 'INFRA-WITHHELD Atlas Orion', visible, budget: 3000});
  assert.deepEqual(r.results, r2.results); // identical scores: no IDF leak
  await assert.rejects(e.readSection({id: '99_Infra/Infra_privee.md#infra-privee', visible}), {status: 404});
});

test('incremental update reparses only the modified note and reports section changes', async () => {
  const {files, projectMap, withheld} = fixture();
  const visible = notWithheld(withheld);
  const {e, source} = await engineFor(files, projectMap);
  const since = e.state.revision;
  const atlas = source.files.get('02_Projets/Atlas.md');
  const id = e.searchSections({projectId: 'atlas', query: 'disque sauvegardes', visible}).sources[0].id;
  // Source changes but index not refreshed: every view fails closed.
  source.files.set('02_Projets/Atlas.md', atlas.replace('disque B7', 'disque C9'));
  source.revision = 'r2';
  assert.equal(e.freshness(), 'stale');
  await assert.rejects(e.readSection({id, visible}), {status: 409, code: 'index_stale'});
  assert.throws(() => e.getContext({projectId: 'atlas', visible}), {code: 'index_stale'});
  assert.throws(() => e.searchSections({query: 'x', visible}), {code: 'index_stale'});
  source.reads = 0;
  const up = await e.refresh();
  assert.deepEqual([up.stats.parsed, up.stats.reused, source.reads], [1, 5, 1]);
  const ch = e.getChanges({projectId: 'atlas', visible, since, budget: 800});
  assert.equal(ch.changes.length, 1);
  assert.match(json(ch.changes), /C9/);
  assert.equal(e.getChanges({projectId: 'orion', visible, since}).changes, undefined);
  const full = e.getChanges({projectId: 'atlas', visible, since: 999});
  assert.equal(full.full_resync, true);
});

test('rename reuses the parse; deletion and revoked access remove index entries only', async () => {
  const {files, projectMap, withheld} = fixture();
  const visible = notWithheld(withheld);
  const {e, source} = await engineFor(files, projectMap);
  const orion = source.files.get('02_Projets/Orion.md');
  source.files.delete('02_Projets/Orion.md');
  source.files.set('02_Projets/Orion_v2.md', orion);
  source.revision = 'r2';
  e.setProjectMap({...projectMap, projects: projectMap.projects.map(p => p.id === 'orion' ? {...p, notes: ['02_Projets/Orion_v2.md']} : p)});
  source.reads = 0;
  const up = await e.refresh();
  assert.deepEqual([up.stats.renamed, up.stats.parsed, source.reads], [1, 0, 0]);
  assert.match(json(e.getContext({projectId: 'orion', visible, budget: 800})), /Orion_v2\.md/);
  // Revocation: the approved source stops listing the note.
  source.files.delete('02_Projets/Borealis_Index.md');
  source.revision = 'r3';
  const r = await e.refresh();
  assert.equal(r.stats.removed, 1);
  assert.equal(e.searchSections({query: 'BOR-777', visible}).total, 0);
  // Per-actor revocation without refresh: visibility predicate alone hides it.
  const noOrion = p => visible(p) && !p.includes('Orion');
  assert.equal(e.searchSections({query: 'ORI-FREEZE', visible: noOrion}).total, 0);
});

test('persistence is atomic, reopen is reproducible, corruption requires explicit rebuild', async () => {
  const {files, projectMap, withheld} = fixture();
  const visible = notWithheld(withheld);
  const dir = await mkdtemp(join(tmpdir(), 'nomade-context-'));
  const file = join(dir, 'index.json');
  const {e} = await engineFor(files, projectMap, {store: new FileIndexStore(file)});
  const a = e.getContext({projectId: 'atlas', visible, budget: 1000});
  await writeFile(file + '.tmp-crash', '{partial'); // leftover of an interrupted write is ignored
  const source = memorySource(files);
  const e2 = new ContextEngine({source, projectMap, store: new FileIndexStore(file)});
  await e2.open();
  source.reads = 0;
  assert.equal((await e2.refresh()).unchanged, true);
  assert.equal(source.reads, 0);
  assert.deepEqual(e2.getContext({projectId: 'atlas', visible, budget: 1000}), a);
  const raw = await readFile(file, 'utf8');
  await writeFile(file, raw.replace('FX-17', 'FX-18'));
  const e3 = new ContextEngine({source, projectMap, store: new FileIndexStore(file)});
  await assert.rejects(e3.open(), CorruptIndexError);
  await e3.rebuild();
  assert.deepEqual(e3.getContext({projectId: 'atlas', visible, budget: 1000}).blockers, a.blockers);
});

test('a source that changes during indexing aborts without partial state', async () => {
  const {files, projectMap} = fixture();
  const source = memorySource(files);
  const e = new ContextEngine({source, projectMap});
  await e.refresh();
  const before = e.state;
  source.files.set('02_Projets/Orion.md', files['02_Projets/Orion.md'] + '\nedit');
  const read = source.read; source.read = async p => (p.includes('Orion') ? 'tampered' : read(p));
  await assert.rejects(e.refresh(), {status: 409});
  assert.equal(e.state, before);
});

test('N3 reads verified UTF-8 pages that reassemble the exact section', async () => {
  const {files, projectMap, withheld} = fixture();
  const visible = notWithheld(withheld);
  const big = '# Big\n\n## Énorme\n' + 'é€😀 ligne accentuée\n'.repeat(1200);
  const {e} = await engineFor({...files, '02_Projets/Big.md': big}, projectMap);
  const sections = e.state.notes['02_Projets/Big.md'].sections;
  assert.ok(sections.length > 5 && sections.every(s => s.bytes <= 1600 * 1.5 + 200));
  const parts = [];
  for (const s of sections) {
    let offset = 0;
    do { const r = await e.readSection({id: s.id, visible, offset}); parts.push(r.content); offset = r.next_offset; } while (offset !== null);
  }
  assert.equal(parts.join('\n'), big);
});

test('output is deterministic across engines', async () => {
  const {files, projectMap, withheld} = fixture();
  const visible = notWithheld(withheld);
  const [{e: a}, {e: b}] = await Promise.all([engineFor(files, projectMap), engineFor(files, projectMap)]);
  for (const [m, args] of [['getContext', {projectId: 'atlas', budget: 900}], ['searchSections', {query: 'balise recalibrer'}]]) {
    assert.equal(json(a[m]({...args, visible})), json(b[m]({...args, visible})));
  }
});

test('MCP-style adapter validates arguments and authorization', async () => {
  const {files, projectMap, withheld} = fixture();
  const {e} = await engineFor(files, projectMap);
  const tools = new ContextTools(e, {authorize: actor => {
    if (actor?.id !== 'reader' || !actor.scopes.includes('read')) throw Object.assign(Error('denied'), {status: 403});
    return notWithheld(withheld);
  }});
  const reader = {id: 'reader', scopes: ['read']};
  await assert.rejects(tools.call({id: 'reader', scopes: []}, 'project_get_context', {project_id: 'atlas'}), {status: 403});
  await assert.rejects(tools.call({id: 'x', scopes: ['read']}, 'project_get_context', {project_id: 'atlas'}), {status: 403});
  await assert.rejects(tools.call(reader, 'project_get_context', {project_id: 'atlas', extra: 1}), {status: 400});
  await assert.rejects(tools.call(reader, 'vault_read_note', {}), {status: 404});
  const ctx = await tools.call(reader, 'project_get_context', {project_id: 'orion', budget: 1200});
  assert.match(json(ctx), /ORI-CAL/);
  const s = await tools.call(reader, 'project_search_sections', {query: 'calibration', project_id: 'orion'});
  const sec = await tools.call(reader, 'project_read_section', {id: s.sources[s.results[0].s].id});
  assert.match(sec.content, /ORI-CAL/);
});

test('snapshot reader adapter indexes only what the approved reader serves', async () => {
  const content = '# N\n\n## Blocage\n- Blocage : attente Z-1\n';
  const {createHash} = await import('node:crypto');
  const n = {path: '02_Projets/N.md', bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex')};
  const reader = {commit: 'a'.repeat(40), list: () => ({notes: [n]}), snapshot: async () => ({}), readVerified: async () => ({full: content})};
  const e = new ContextEngine({source: fromSnapshotReader(reader), projectMap: {projects: [{id: 'n', name: 'N', notes: [n.path]}]}});
  await e.refresh();
  assert.equal(e.state.source_revision, 'a'.repeat(40));
  assert.match(json(e.getContext({projectId: 'n', visible: () => true, budget: 1000}).blockers), /Z-1/);
});

test('relay event schema is versioned, provenance-bound and disabled', () => {
  assert.equal(RELAY_EVENTS_ENABLED, false);
  const ev = validateRelayEvent({schema_version: 1, project_id: 'atlas', provenance: {agent: 'claude', at: '2026-11-29T12:00:00Z', source_ref: 'issue#13'}, completed: ['x'], blockers: []});
  assert.equal(ev.trust, 'agent_claim');
  assert.throws(() => validateRelayEvent({schema_version: 1, project_id: 'atlas', completed: ['x']}));
  assert.throws(() => validateRelayEvent({schema_version: 2}));
});

test('parser: stable anchors, duplicate headings, fences, frontmatter', () => {
  const p = parseNote('a.md', '---\ntitle: T\n---\n# A\n## Log\nx\n## Log\n```\n# not a heading\n```\n');
  assert.deepEqual(p.sections.map(s => s.id), ['a.md#a', 'a.md#a/log', 'a.md#a/log~2']);
  assert.equal(p.frontmatter.title, 'T');
});
