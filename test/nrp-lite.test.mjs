// PR-06b — NRP-lite schema 2 (docs/NOMADE_NRP_LITE.md §9). Fictional data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {renderReportNote, reportId, reportSlug, validateReport} from '../src/doc-report.mjs';
import {ContextEngine, memorySource} from '../packages/nomade-context/index.mjs';
import {resolveNrp} from '../packages/nomade-context/src/engine.mjs';

const P = 'atelier-demo';
const base = {schema_version: 2, project_id: P, mission: 'MSN-FIX-01', revision: 1, source_ref: 'fixture://r', summary: 'Rapport.', completed: [], blockers: [], next_actions: [], references: []};
const dir = project => `01_Inbox/AI_Reports/${project}/`;
const id = r => reportId(validateReport(r));
// Like production: the publication chain records, per project, the reports' reception order
// (journal order, newest first) in the pinned generation policy; the engine receives it as
// `reception`. Reports are received in the order they are passed.
const RECEPTION = Symbol('reception');
function vault(reports, extra = {}, {attested = true} = {}) {
  const files = {...extra}, received = {};
  for (const [r, agent] of reports) {
    files[dir(r.project_id) + reportSlug(validateReport(r)) + '.md'] = renderReportNote(r, {agent});
    (received[r.project_id] ??= []).unshift(id(r));
  }
  if (attested) files[RECEPTION] = received;
  return files;
}
async function view(files, {visible = () => true, budget = 3000, projects = [P], ownerRecords = null, reception = files[RECEPTION] ?? null} = {}) {
  const projectMap = {schema_version: 1, approved_commit: '1'.repeat(40), projects: projects.map(p => ({id: p, name: 'Projet ' + p, status: 'active', notes: []}))};
  const e = new ContextEngine({source: memorySource(files, 'r1'), projectMap, ownerRecords, reception});
  await e.refresh();
  return e.getContext({projectId: P, visible, budget});
}
const values = c => c.values.map(v => [v.v, v.a]).sort();

test('AUD-04 fixture in schema 2: targeted self-correction applied, cross-agent conflict contested', async () => {
  const r1 = {...base, at: '2026-11-12T09:00:00Z', decisions: [{key: 'stockage', text: 'SQLite retenu pour les événements'}, {key: 'auth', text: 'OAuth seul'}]};
  const r2 = {...base, revision: 2, at: '2026-11-20T09:00:00Z', decisions: [{key: 'stockage', text: 'MariaDB retenue'}], supersedes: [{key: 'stockage', version: id(r1)}]};
  const r3 = {...base, revision: 3, mission: 'MSN-FIX-02', at: '2026-11-21T09:00:00Z', decisions: [{key: 'auth', text: 'OAuth + clé API'}]};
  const v = await view(vault([[r1, 'agent-a'], [r2, 'agent-a'], [r3, 'agent-b']]));
  const stockage = v.decisions.filter(d => d.k === 'stockage');
  assert.deepEqual(stockage.map(d => [d.t, d.a, d.p]), [['MariaDB retenue', 'agent-a', 'declared']], 'one decision in force');
  assert.ok(v.superseded.some(d => d.k === 'stockage' && /SQLite/.test(d.t) && d.by?.[0] === id(r2)), 'replaced value kept in history');
  assert.ok(!v.decisions.some(d => d.k === 'auth'), 'no certain value for a contested key');
  const auth = v.contradictions.find(c => c.key === 'auth');
  assert.equal(auth.contest, true);
  assert.deepEqual(values(auth), [['OAuth + clé API', 'agent-b'], ['OAuth seul', 'agent-a']]);
  assert.ok(!JSON.stringify(v).includes('"p":"owner"'), 'no owner authority without an attested arbitration');
});

test('self-contradiction without a target is contested; a strict repetition is deduplicated', async () => {
  const r1 = {...base, at: '2026-11-12T09:00:00Z', decisions: [{key: 'cache', text: 'Redis'}]};
  const r2 = {...base, revision: 2, at: '2026-11-13T09:00:00Z', decisions: [{key: 'cache', text: 'Memcached'}]};
  const r3 = {...base, revision: 3, at: '2026-11-14T09:00:00Z', decisions: [{key: 'cache', text: '  Redis '.trim()}], summary: 'Répétition.'};
  const v = await view(vault([[r1, 'agent-a'], [r2, 'agent-a'], [r3, 'agent-a']]));
  assert.deepEqual(values(v.contradictions.find(c => c.key === 'cache')), [['Memcached', 'agent-a'], ['Redis', 'agent-a']], 'no last-write-wins, even for the same agent');
  const dup = await view(vault([[r1, 'agent-a'], [r3, 'agent-a']]));
  assert.deepEqual(dup.decisions.filter(d => d.k === 'cache').map(d => [d.t, d.also]), [['Redis', ['agent-a']]], 'identical value merged, sources kept');
});

test('agent A cannot replace agent B: refusal, both values visible, CONTEST', async () => {
  const rb = {...base, at: '2026-11-12T09:00:00Z', decisions: [{key: 'deploiement', text: 'Raspberry Pi'}]};
  const ra = {...base, revision: 2, at: '2026-11-13T09:00:00Z', decisions: [{key: 'deploiement', text: 'VPS'}], supersedes: [{key: 'deploiement', version: id(rb)}]};
  const v = await view(vault([[rb, 'agent-b'], [ra, 'agent-a']]));
  assert.deepEqual(values(v.contradictions.find(c => c.key === 'deploiement')), [['Raspberry Pi', 'agent-b'], ['VPS', 'agent-a']]);
  assert.deepEqual(v.refusals.map(x => [x.k, x.reason, x.a]), [['deploiement', 'not_author', 'agent-a']]);
  assert.ok(!(v.superseded ?? []).some(d => d.k === 'deploiement'));
});

test('forks of one version by the same author stay contested; other project and unknown targets are refused uniformly', async () => {
  const r1 = {...base, at: '2026-11-12T09:00:00Z', decisions: [{key: 'langue', text: 'Français'}]};
  const f1 = {...base, revision: 2, at: '2026-11-13T09:00:00Z', decisions: [{key: 'langue', text: 'Anglais'}], supersedes: [{key: 'langue', version: id(r1)}]};
  const f2 = {...base, revision: 3, at: '2026-11-13T09:00:00Z', decisions: [{key: 'langue', text: 'Espagnol'}], supersedes: [{key: 'langue', version: id(r1)}]};
  const v = await view(vault([[r1, 'agent-a'], [f1, 'agent-a'], [f2, 'agent-a']]));
  assert.deepEqual(values(v.contradictions.find(c => c.key === 'langue')), [['Anglais', 'agent-a'], ['Espagnol', 'agent-a']]);
  assert.ok(v.superseded.some(d => d.k === 'langue' && d.t === 'Français'));
  // Target in another project, and a version that does not exist: the same reason.
  const other = {...base, project_id: 'autre-projet', at: '2026-11-12T09:00:00Z', decisions: [{key: 'langue', text: 'Italien'}]};
  const x1 = {...base, revision: 4, at: '2026-11-14T09:00:00Z', decisions: [{key: 'langue', text: 'Portugais'}], supersedes: [{key: 'langue', version: id(other)}]};
  const x2 = {...base, revision: 5, at: '2026-11-14T09:00:00Z', decisions: [{key: 'langue', text: 'Portugais'}], supersedes: [{key: 'langue', version: 'f'.repeat(16)}], summary: 'Autre.'};
  const w = await view(vault([[other, 'agent-a'], [x1, 'agent-a'], [x2, 'agent-a']]), {projects: [P, 'autre-projet']});
  assert.deepEqual(w.refusals.map(r => r.reason), ['unknown_target', 'unknown_target']);
  assert.ok(!JSON.stringify(w).includes('Italien'), 'nothing of the other project leaks');
});

test('mutual and self references never resolve: refused without order, one side not_prior with it', () => {
  const s = {id: 'x'};
  const item = (report, sup, value) => ({key: 'k', value, text: value, line: 1, s, nrp: {key: 'k', author: 'agent-a', report, project: P, at: null, supersedes: sup.map(v => ({key: 'k', version: v})), refs: []}});
  const A = 'a'.repeat(16), B = 'b'.repeat(16), C = 'c'.repeat(16);
  const make = () => [item(A, [B], 'A'), item(B, [A], 'B'), item(C, [C], 'C')];
  const none = resolveNrp(make(), ref => ({ref, verified: false}));
  assert.deepEqual(none.refusals.map(x => x.reason).sort(), ['order_unattested', 'order_unattested', 'self_reference']);
  assert.deepEqual(none.history, []);
  assert.deepEqual(none.contested[0].items.map(i => i.value).sort(), ['A', 'B', 'C']);
  // Attested order (newest first): A received after B, so A -> B applies and B -> A is not_prior.
  const ordered = resolveNrp(make(), ref => ({ref, verified: false}), new Map([[A, 0], [B, 1], [C, 2]]));
  assert.deepEqual(ordered.refusals.map(x => x.reason).sort(), ['not_prior', 'self_reference']);
  assert.deepEqual(ordered.history.map(i => i.value), ['B']);
});

test('without the pinned reception order, no anteriority is claimed; a digest note never attests it', async () => {
  const r1 = {...base, at: '2026-11-12T09:00:00Z', decisions: [{key: 'k', text: 'Ancienne'}]};
  const r2 = {...base, revision: 2, at: '2026-11-13T09:00:00Z', decisions: [{key: 'k', text: 'Nouvelle'}], supersedes: [{key: 'k', version: id(r1)}]};
  const v = await view(vault([[r1, 'agent-a'], [r2, 'agent-a']], {}, {attested: false}));
  assert.deepEqual(v.refusals.map(r => r.reason), ['order_unattested']);
  assert.equal(v.contradictions.find(c => c.key === 'k').values.length, 2);
  // A generated digest listed by the map, with the right order, is still only a note.
  const digest = ['---', 'type: ai-report-digest', 'generated: true', `project: ${P}`, 'trust: agent_claim', '---', '', `# Synthèse ${P}`, '', '## Rapports sources', '',
    `- ${id(r2)} ${dir(P)}x.md`, `- ${id(r1)} ${dir(P)}y.md`, ''].join('\n');
  const files = vault([[r1, 'agent-a'], [r2, 'agent-a']], {[dir(P) + 'Synthese.md']: digest}, {attested: false});
  const projectMap = {schema_version: 1, approved_commit: '1'.repeat(40), projects: [{id: P, name: 'Projet ' + P, status: 'active', notes: [dir(P) + 'Synthese.md']}]};
  const e = new ContextEngine({source: memorySource(files, 'r1'), projectMap});
  await e.refresh();
  assert.deepEqual(e.getContext({projectId: P, visible: () => true, budget: 3000}).refusals.map(r => r.reason), ['order_unattested']);
  // The pinned record of another project does not apply either.
  const w = await view(vault([[r1, 'agent-a'], [r2, 'agent-a']], {}, {attested: false}), {reception: {'autre-projet': [id(r2), id(r1)]}});
  assert.deepEqual(w.refusals.map(r => r.reason), ['order_unattested']);
});

test('an ambiguous target (same version twice) is refused like an unknown one', async () => {
  const r1 = {...base, at: '2026-11-12T09:00:00Z', decisions: [{key: 'k', text: 'Ancienne'}]};
  const r2 = {...base, revision: 2, at: '2026-11-13T09:00:00Z', decisions: [{key: 'k', text: 'Nouvelle'}], supersedes: [{key: 'k', version: id(r1)}]};
  const files = vault([[r1, 'agent-a'], [r2, 'agent-a']]);
  const copy = renderReportNote(r1, {agent: 'agent-a'});
  files[dir(P) + 'copie.md'] = copy;
  const v = await view(files);
  assert.deepEqual(v.refusals.map(r => r.reason), ['unknown_target']);
  assert.ok(!(v.superseded ?? []).some(d => d.k === 'k'));
});

test('owner arbitration: explicit, on precise versions; a later agent value re-opens CONTEST', async () => {
  const ra = {...base, at: '2026-11-12T09:00:00Z', decisions: [{key: 'hebergement', text: 'Raspberry Pi'}]};
  const rb = {...base, revision: 2, mission: 'MSN-FIX-02', at: '2026-11-13T09:00:00Z', decisions: [{key: 'hebergement', text: 'VPS'}]};
  const files = vault([[ra, 'agent-a'], [rb, 'agent-b']]);
  const keep = {schema: 1, arbitrations: [{project: P, key: 'hebergement', versions: [id(ra), id(rb)], decision: 'keep', keep: id(rb), at: '2026-11-14T09:00:00Z'}]};
  const v = await view(files, {ownerRecords: keep});
  assert.deepEqual(v.decisions.filter(d => d.k === 'hebergement').map(d => [d.t, d.p]), [['VPS', 'owner']]);
  assert.ok(v.superseded.some(d => d.k === 'hebergement' && d.t === 'Raspberry Pi' && d.by?.[0] === 'owner'));
  assert.ok(!(v.contradictions ?? []).some(c => c.key === 'hebergement'));
  // A value decided by the owner, not taken from a report.
  const value = {schema: 1, arbitrations: [{project: P, key: 'hebergement', versions: [id(ra), id(rb)], decision: 'value', text: 'Serveur dédié', at: '2026-11-14T09:00:00Z'}]};
  const w = await view(files, {ownerRecords: value});
  assert.deepEqual(w.decisions.filter(d => d.k === 'hebergement').map(d => [d.t, d.p, d.a]), [['Serveur dédié', 'owner', 'owner']]);
  // A later, non-arbitrated agent value re-opens a CONTEST against the owner value.
  const rc = {...base, revision: 3, mission: 'MSN-FIX-03', at: '2026-11-15T09:00:00Z', decisions: [{key: 'hebergement', text: 'Cloud public'}]};
  const x = await view(vault([[ra, 'agent-a'], [rb, 'agent-b'], [rc, 'agent-c']]), {ownerRecords: keep});
  const c = x.contradictions.find(y => y.key === 'hebergement');
  assert.deepEqual(c.values.map(y => [y.v, y.p]), [['VPS', 'owner'], ['Cloud public', 'declared']]);
  assert.ok(!(x.decisions ?? []).some(d => d.k === 'hebergement'));
  // Keep of a value the reader cannot see: no effect for that reader (nothing revealed).
  const hidden = await view(files, {ownerRecords: keep, visible: p => !p.includes(reportSlug(validateReport(rb)))});
  assert.ok(!JSON.stringify(hidden).includes('"p":"owner"'));
});

test('an arbitration survives retention: the owner value stands, later agent values contest it', async () => {
  const ra = {...base, at: '2026-11-12T09:00:00Z', decisions: [{key: 'k', text: 'Ambre'}]};
  const rb = {...base, revision: 2, mission: 'MSN-FIX-02', at: '2026-11-13T09:00:00Z', decisions: [{key: 'k', text: 'Cuivre'}]};
  const later = {...base, revision: 3, mission: 'MSN-FIX-03', at: '2026-11-20T09:00:00Z', decisions: [{key: 'k', text: 'Laiton'}]};
  // Only the later report is still in the generation: the arbitrated versions left the projection.
  const files = vault([[later, 'agent-c']]);
  const keep = {schema: 1, arbitrations: [{project: P, key: 'k', versions: [id(ra), id(rb)], decision: 'keep', keep: id(ra), kept_text: 'Ambre', at: '2026-11-14T09:00:00Z'}]};
  const v = await view(files, {ownerRecords: keep});
  const c = v.contradictions.find(x => x.key === 'k');
  assert.deepEqual(c.values.map(x => [x.v, x.p]), [['Ambre', 'owner'], ['Laiton', 'declared']], 'never replaced silently');
  assert.ok(!(v.decisions ?? []).some(d => d.k === 'k'));
  const value = {schema: 1, arbitrations: [{project: P, key: 'k', versions: [id(ra), id(rb)], decision: 'value', text: 'Or', at: '2026-11-14T09:00:00Z'}]};
  assert.deepEqual((await view(files, {ownerRecords: value})).contradictions.find(x => x.key === 'k').values.map(x => [x.v, x.p]), [['Or', 'owner'], ['Laiton', 'declared']]);
  // Alone, the owner value is the decision.
  const alone = await view(vault([[{...base, at: '2026-11-21T09:00:00Z', decisions: [{key: 'autre', text: 'x'}]}, 'agent-c']]), {ownerRecords: keep});
  assert.deepEqual(alone.decisions.filter(d => d.k === 'k').map(d => [d.t, d.p]), [['Ambre', 'owner']]);
  // Kept version still served but hidden from this reader: no effect (nothing revealed).
  const both = vault([[ra, 'agent-a'], [later, 'agent-c']]);
  const hidden = await view(both, {ownerRecords: keep, visible: p => !p.includes(reportSlug(validateReport(ra)))});
  assert.ok(!JSON.stringify(hidden).includes('Ambre'));
});

test('owner records are strictly validated', () => {
  const ok = {schema: 1, arbitrations: [], moves: []};
  assert.doesNotThrow(() => new ContextEngine({source: memorySource({}, 'r1'), ownerRecords: ok}));
  for (const bad of [{schema: 2}, {schema: 1, extra: []},
    {schema: 1, arbitrations: [{project: P, key: 'k', versions: ['x'], decision: 'keep', keep: 'x', at: '2026-11-14T09:00:00Z'}]},
    {schema: 1, arbitrations: [{project: P, key: 'k', versions: ['a'.repeat(16)], decision: 'keep', keep: 'b'.repeat(16), at: '2026-11-14T09:00:00Z'}]},
    {schema: 1, arbitrations: [{project: P, key: 'k', versions: ['a'.repeat(16)], decision: 'value', at: '2026-11-14T09:00:00Z'}]},
    {schema: 1, moves: [{from: 'a.md', to: 'a.md', sha256: '0'.repeat(64), at: '2026-11-14T09:00:00Z'}]},
    {schema: 1, moves: [{from: '../x.md', to: 'b.md', sha256: 'z', at: '2026-11-14T09:00:00Z'}]}]) {
    assert.throws(() => new ContextEngine({source: memorySource({}, 'r1'), ownerRecords: bad}), /Invalid owner records/, JSON.stringify(bad));
  }
});

test('attested moves: moved, changed, and uniform not found when unattested, ambiguous or unreadable', async () => {
  const files = {'02_Projets/Nouveau.md': '# Nouveau\n\nContenu déplacé.\n', 'Privé/Cible.md': '# Cible\n\nPrivé.\n'};
  const {createHash} = await import('node:crypto');
  const sha = t => createHash('sha256').update(t).digest('hex');
  const records = moves => ({schema: 1, moves});
  const at = '2026-11-14T09:00:00Z';
  const engine = async rec => {
    const e = new ContextEngine({source: memorySource(files, 'r1'), projectMap: {schema_version: 1, approved_commit: '1'.repeat(40), projects: []}, ownerRecords: rec});
    await e.refresh();
    return e;
  };
  const visible = p => !p.startsWith('Privé/');
  const e1 = await engine(records([{from: '02_Projets/Ancien.md', to: '02_Projets/Nouveau.md', sha256: sha(files['02_Projets/Nouveau.md']), at}]));
  assert.deepEqual((({kind, to, status}) => ({kind, to, status}))(await e1.readSection({id: '02_Projets/Ancien.md#_', visible})), {kind: 'moved', to: '02_Projets/Nouveau.md', status: 'moved'});
  const e2 = await engine(records([{from: '02_Projets/Ancien.md', to: '02_Projets/Nouveau.md', sha256: '0'.repeat(64), at}]));
  assert.equal((await e2.readSection({id: '02_Projets/Ancien.md#_', visible})).status, 'changed');
  const notFound = {status: 404, message: 'Section unavailable'};
  const e3 = await engine(null);
  await assert.rejects(e3.readSection({id: '02_Projets/Ancien.md#_', visible}), notFound, 'no attestation: uniform not found');
  const e4 = await engine(records([{from: '02_Projets/Ancien.md', to: '02_Projets/Nouveau.md', sha256: '0'.repeat(64), at}, {from: '02_Projets/Ancien.md', to: '02_Projets/Autre.md', sha256: '0'.repeat(64), at}]));
  await assert.rejects(e4.readSection({id: '02_Projets/Ancien.md#_', visible}), notFound, 'ambiguous');
  const e5 = await engine(records([{from: '02_Projets/Ancien.md', to: 'Privé/Cible.md', sha256: '0'.repeat(64), at}]));
  await assert.rejects(e5.readSection({id: '02_Projets/Ancien.md#_', visible}), notFound, 'target unreadable: nothing revealed');
});

test('references: a served readable note is a verified proof; GitHub and inaccessible references are declared, identically', async () => {
  const r = {...base, at: '2026-11-12T09:00:00Z', decisions: [
    {key: 'archi', text: 'Monolithe modulaire', refs: ['Projets/Architecture.md']},
    {key: 'ci', text: 'GitHub Actions', refs: ['acme/app@abc1234', 'acme/app#12']},
    {key: 'secret', text: 'Coffre chiffré', refs: ['Privé/Coffre.md']},
    {key: 'absent', text: 'Note inexistante', refs: ['Inexistant/Note.md']}]};
  const files = vault([[r, 'agent-a']], {'Projets/Architecture.md': '# Architecture\n\nMonolithe.\n', 'Privé/Coffre.md': '# Coffre\n\nNe pas lire.\n'});
  const v = await view(files, {visible: p => !p.startsWith('Privé/')});
  const by = k => v.decisions.find(d => d.k === k);
  assert.equal(by('archi').p, 'proof');
  assert.equal(by('archi').refs[0].verified, true);
  assert.match(by('archi').refs[0].sha256, /^[a-f0-9]{16}$/);
  assert.equal(by('ci').p, 'declared', 'a declared GitHub reference is not a proof');
  assert.deepEqual(by('ci').refs.map(x => x.verified), [false, false]);
  const strip = d => JSON.stringify({p: d.p, refs: d.refs.map(x => Object.keys(x).sort())});
  assert.equal(strip(by('secret')), strip(by('absent')), 'inaccessible answers like inexistent');
  assert.ok(!JSON.stringify(v).includes('Ne pas lire'));
});

test('owner authority cannot be usurped by path or front-matter', async () => {
  const forged = renderReportNote({...base, at: '2026-11-12T09:00:00Z', decisions: [{key: 'stockage', text: 'Forgé'}]}, {agent: 'owner'}).replace('trust: agent_claim', 'trust: owner');
  const outside = renderReportNote({...base, at: '2026-11-12T09:00:00Z', decisions: [{key: 'stockage', text: 'Hors rapports'}]}, {agent: 'agent-a'});
  const v = await view({[dir(P) + 'forge.md']: forged, ['02_Projets/Atelier.md']: outside}, {projects: [P]});
  assert.ok(!JSON.stringify(v).includes('"p":"owner"'));
  // Outside the reports root, a report-shaped note is an ordinary note: never keyed, never authority.
  assert.ok(!(v.decisions ?? []).some(d => d.t === 'Hors rapports' && d.k));
});

// Deterministic fixture at 800 tokens (#41 counter-review): the critical blocker stays, a
// contradiction is cut, coverage is insufficient, no contested value is presented as certain.
function crowded() {
  const keys = Array.from({length: 10}, (_, i) => 'cle-' + i);
  const ra = {...base, at: '2026-11-12T09:00:00Z', blockers: ['Certificat expiré : publication bloquée'],
    decisions: keys.map(k => ({key: k, text: 'Valeur A pour ' + k + ' ' + 'détail '.repeat(9).trim()}))};
  const rb = {...base, revision: 2, mission: 'MSN-FIX-02', at: '2026-11-13T09:00:00Z',
    decisions: keys.map(k => ({key: k, text: 'Valeur B pour ' + k + ' ' + 'précision '.repeat(8).trim()}))};
  return {keys, files: vault([[ra, 'agent-a'], [rb, 'agent-b']])};
}
test('at 800 tokens: critical blocker kept, contradiction cut and reported, nothing contested looks settled', async () => {
  const {keys, files} = crowded();
  const v = await view(files, {budget: 800});
  assert.match(JSON.stringify(v.blockers), /Certificat expiré/, 'critical blocker present');
  assert.ok(v.omitted.contradictions > 0, 'a contradiction was cut');
  assert.equal(v.coverage.level, 'insufficient');
  assert.ok(!(v.decisions ?? []).some(d => keys.includes(d.k)), 'no contested key among decisions');
  assert.ok((v.contradictions ?? []).every(c => c.values.length === 2));
});

test('mission path (getContext with task) keeps the same invariant', async () => {
  const {keys, files} = crowded();
  const projectMap = {schema_version: 1, approved_commit: '1'.repeat(40), projects: [{id: P, name: 'Projet ' + P, status: 'active', notes: []}]};
  const e = new ContextEngine({source: memorySource(files, 'r1'), projectMap});
  await e.refresh();
  const roomy = e.getContext({projectId: P, visible: () => true, budget: 6000, task: 'valeur cle-3'});
  assert.equal(roomy.contradictions.length, keys.length, 'every contest shown when it fits');
  assert.ok(roomy.sections.length && roomy.sections.every(x => x.contested?.length), 'excerpts stating a contested key are flagged');
  const tight = e.getContext({projectId: P, visible: () => true, budget: 800, task: 'valeur cle-3'});
  assert.match(JSON.stringify(tight.blockers), /Certificat expiré/);
  assert.ok(tight.omitted.contradictions > 0);
  assert.equal(tight.coverage.level, 'insufficient');
  assert.ok((tight.sections ?? []).every(x => x.contested?.length), 'no unflagged excerpt for a contested key');
});

test('duplicates are strict: case and accents differ, only whitespace is normalised', async () => {
  const mk = (rev, text, agent) => [{...base, revision: rev, at: '2026-11-12T09:00:00Z', summary: 'R' + rev + '.', decisions: [{key: 'k', text}]}, agent];
  const v1 = await view(vault([mk(1, 'Redis', 'agent-a'), mk(2, 'redis', 'agent-a')]));
  assert.equal(v1.contradictions.find(c => c.key === 'k').values.length, 2, 'case is significant');
  const v2 = await view(vault([mk(1, 'Café', 'agent-a'), mk(2, 'Cafe', 'agent-a')]));
  assert.equal(v2.contradictions.find(c => c.key === 'k').values.length, 2, 'accents are significant');
  const v3 = await view(vault([mk(1, 'Redis cluster', 'agent-a'), mk(2, 'Redis  cluster', 'agent-a')]));
  assert.deepEqual(v3.decisions.filter(d => d.k === 'k').map(d => d.t), ['Redis cluster'], 'whitespace-only difference deduplicated');
});

test('anteriority: with the pinned reception order, a target received after the citing report is refused', async () => {
  const r1 = {...base, at: '2026-11-12T09:00:00Z', decisions: [{key: 'k', text: 'Ancienne'}]};
  const r2 = {...base, revision: 2, at: '2026-11-13T09:00:00Z', decisions: [{key: 'k', text: 'Nouvelle'}], supersedes: [{key: 'k', version: id(r1)}]};
  const files = vault([[r1, 'agent-a'], [r2, 'agent-a']], {}, {attested: false});
  const ok = await view(files, {reception: {[P]: [id(r2), id(r1)]}}); // newest first: r1 received before r2
  assert.deepEqual(ok.decisions.filter(d => d.k === 'k').map(d => d.t), ['Nouvelle']);
  const bad = await view(files, {reception: {[P]: [id(r1), id(r2)]}}); // target received AFTER the citing report
  assert.deepEqual((bad.refusals ?? []).map(r => r.reason), ['not_prior']);
  assert.equal(bad.contradictions.find(c => c.key === 'k').values.length, 2);
  assert.throws(() => new ContextEngine({source: memorySource({}, 'r1'), reception: {[P]: ['nope']}}), /Invalid reception order/);
});

test('an agent cannot supersede an arbitrated version: the owner value stays and the new value contests it', async () => {
  const ra = {...base, at: '2026-11-12T09:00:00Z', decisions: [{key: 'hebergement', text: 'Raspberry Pi'}]};
  const rb = {...base, revision: 2, mission: 'MSN-FIX-02', at: '2026-11-13T09:00:00Z', decisions: [{key: 'hebergement', text: 'VPS'}]};
  // agent-b later supersedes its own (arbitrated, kept) version.
  const rb2 = {...base, revision: 3, mission: 'MSN-FIX-02', at: '2026-11-15T09:00:00Z', decisions: [{key: 'hebergement', text: 'VPS géré'}], supersedes: [{key: 'hebergement', version: id(rb)}]};
  const keep = {schema: 1, arbitrations: [{project: P, key: 'hebergement', versions: [id(ra), id(rb)], decision: 'keep', keep: id(rb), at: '2026-11-14T09:00:00Z'}]};
  const v = await view(vault([[ra, 'agent-a'], [rb, 'agent-b'], [rb2, 'agent-b']]), {ownerRecords: keep});
  const c = v.contradictions.find(x => x.key === 'hebergement');
  assert.deepEqual(c.values.map(x => [x.v, x.p]), [['VPS', 'owner'], ['VPS géré', 'declared']]);
  assert.deepEqual(v.refusals.map(r => [r.k, r.reason]), [['hebergement', 'arbitrated']]);
  assert.ok(!(v.decisions ?? []).some(d => d.k === 'hebergement'));
});

test('an owner value carries no note source; a kept value cites its real report', async () => {
  const ra = {...base, at: '2026-11-12T09:00:00Z', decisions: [{key: 'k', text: 'A'}]};
  const rb = {...base, revision: 2, mission: 'MSN-FIX-02', at: '2026-11-13T09:00:00Z', decisions: [{key: 'k', text: 'B'}]};
  const files = vault([[ra, 'agent-a'], [rb, 'agent-b']]);
  const value = await view(files, {ownerRecords: {schema: 1, arbitrations: [{project: P, key: 'k', versions: [id(ra), id(rb)], decision: 'value', text: 'C', at: '2026-11-14T09:00:00Z'}]}});
  const d = value.decisions.find(x => x.k === 'k');
  assert.equal(d.s, undefined); assert.equal(d.owner_record, '2026-11-14T09:00:00Z');
  assert.ok(!value.sources.some(x => !x.path.startsWith(dir(P))), 'only real notes are cited');
  const kept = await view(files, {ownerRecords: {schema: 1, arbitrations: [{project: P, key: 'k', versions: [id(ra), id(rb)], decision: 'keep', keep: id(rb), at: '2026-11-14T09:00:00Z'}]}});
  const k = kept.decisions.find(x => x.k === 'k');
  assert.match(kept.sources[k.s].path, new RegExp('^' + dir(P)));
});

test('deposit refuses whole-report replacement, duplicate keys and targets without a new value', () => {
  const r1 = {...base, at: '2026-11-12T09:00:00Z', decisions: [{key: 'a', text: 'x'}]};
  assert.throws(() => validateReport({...r1, supersedes: [id(r1)]}), /whole report/);
  assert.throws(() => validateReport({...r1, decisions: [{key: 'a', text: 'x'}, {key: 'a', text: 'y'}]}), /duplicate key/);
  assert.throws(() => validateReport({...r1, supersedes: [{key: 'b', version: id(r1)}]}), /key without decision/);
  assert.throws(() => validateReport({...r1, decisions: [{key: 'Bad Key', text: 'x'}]}), /decisions/);
  assert.throws(() => validateReport({...r1, decisions: [{key: 'a', text: 'x', refs: ['javascript:alert(1)']}]}), /refs/);
});

test('generated digests never re-introduce keyed decisions; schema 1 reports keep their behaviour', async () => {
  const digest = ['---', 'type: ai-report-digest', 'generated: true', `project: ${P}`, 'trust: agent_claim', '---', '', `# Synthèse ${P}`, '', '## Décisions', '',
    '- Décision [stockage] : SQLite retenu (rapport 1)', '- Décision [stockage] : MariaDB retenue (rapport 2)', ''].join('\n');
  const r = {...base, at: '2026-11-20T09:00:00Z', decisions: [{key: 'stockage', text: 'MariaDB retenue'}]};
  const files = {...vault([[r, 'agent-a']]), [dir(P) + 'Synthese.md']: digest};
  const projectMap = {schema_version: 1, approved_commit: '1'.repeat(40), projects: [{id: P, name: 'Projet ' + P, status: 'active', notes: [dir(P) + 'Synthese.md']}]};
  const e = new ContextEngine({source: memorySource(files, 'r1'), projectMap});
  await e.refresh();
  const v = e.getContext({projectId: P, visible: () => true, budget: 3000});
  assert.deepEqual(v.decisions.map(d => d.t), ['MariaDB retenue']);
  assert.ok(!JSON.stringify(v.contradictions ?? []).includes('SQLite'));
  // Schema 1: whole-report supersedes are still accepted and nothing is keyed.
  const s1 = {...base, schema_version: 1, at: '2026-11-12T09:00:00Z', decisions: ['stockage: SQLite'], supersedes: ['0123456789abcdef']};
  assert.match(renderReportNote(s1, {agent: 'agent-a'}), /^schema: 1$/m);
  const w = await view(vault([[s1, 'agent-a']]), {projects: [P]});
  assert.ok(!JSON.stringify(w).includes('"k":'), 'schema 1 never yields keyed NRP items');
});
