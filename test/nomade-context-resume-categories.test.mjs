// Regression for the generic-resume selection defect diagnosed by Work
// (issue #13, comment 7261920087): volume in blockers/constraints must not
// evict the other requested categories. Fictional data only, self-contained.
import test from 'node:test';
import assert from 'node:assert/strict';
import {ContextEngine, ContextTools, buildView, mcpSize, memorySource} from '../packages/nomade-context/index.mjs';

// ---- Work diagnostic (issue #13, 7261920087): category eviction by volume ----
const lunarNote = missing => {
  const critical = [
    ...Array.from({length: 24}, (_, i) => `## Capteur ${i} — 2026-01-02\n\nBlocage : le banc ${i} attend un adaptateur de couleur propre à la station.`),
    ...Array.from({length: 56}, (_, i) => `## Rayonnage ${i} — 2026-01-02\n\nJamais poser une lentille de la boîte ${i} sur la surface humide.`)
  ].join('\n\n');
  const basics = ['## État — 2026-01-03\n\nÉtat : le prototype de lampe fonctionne.',
    '## Arbitrage — 2026-01-03\n\nFiltre : choix retenu cuivre.\nFiltre : choix retenu ambre.',
    '## Suite — 2026-01-03\n\n- [ ] Mesurer la lueur du verre.'];
  return ['# Verre lunaire', critical, ...(missing ? basics.slice(0, 2) : basics)].join('\n\n');
};
test('generic resume reserves one sourced item per category under critical volume (Verre lunaire)', async () => {
  const path = 'fixtures/verre-lunaire.md';
  for (const missing of [false, true]) {
    const source = memorySource({[path]: lunarNote(missing)}, 'v1');
    const e = new ContextEngine({source, projectMap: {projects: [{id: 'verre-lunaire', name: 'Verre lunaire', notes: [path]}]}, framing: 'text-only'});
    await e.refresh();
    const view = buildView(e.state.notes[path].sections);
    assert.deepEqual([view.status.filter(x => !x.derived).length, view.decisions.length, view.blockers.length, view.next.length], [1, 2, 24, missing ? 0 : 1]);
    assert.equal(view.contradictions.length, 1);
    for (const [spent, budget] of [[1507, 3000], [0, 3000], [0, 1500], [300, 1500]]) {
      const r = await e.resume({projectId: 'verre-lunaire', question: 'On reprend Verre lunaire', visible: x => x === path, budget, spent});
      const cat = r.coverage.categories;
      assert.equal(cat.state, 'attested', `state ${missing} ${spent}/${budget}`);
      assert.equal(cat.blocker, 'attested');
      assert.equal(cat.decision, 'contradicted'); // two attested values, no current decision established
      assert.equal(cat.next, missing ? 'no_extracted_evidence' : 'attested', `next ${missing} ${spent}/${budget}`);
      if (missing) assert.ok(r.coverage.expand_by_category.some(x => x.category === 'next' && x.tool === 'project_search_sections'));
      // critical omissions stay explicit, and the answer is never "full"
      assert.ok(r.n1.critical_omitted > 0);
      assert.equal(r.coverage.level, 'insufficient');
      assert.ok(r.n1.contradictions.length === 1 && r.n1.contradictions[0].values.length === 2);
      // provenance: every shown item points at a source of this note with its hash prefix
      for (const f of ['status', 'decisions', 'blockers', 'constraints', ...(missing ? [] : ['next_actions'])]) {
        assert.ok(r.n1[f]?.length, f);
        for (const it of r.n1[f]) { const src = r.n1.sources[it.s]; assert.equal(src.path, path); assert.match(src.sha256, /^[a-f0-9]{16}$/); }
      }
      // derived entries stay labeled; the attested state comes from a non-derived item
      assert.ok(r.n1.status.some(x => !x.derived && /prototype de lampe/.test(x.t)));
      for (const x of r.n1.status) if (!/^État : /.test(x.t)) assert.equal(x.derived, 'latest dated entry');
      // cumulative budget on the measured final frame
      assert.equal(r.tokens.cumulative, mcpSize(r, 'text-only') + spent);
      assert.ok(r.tokens.cumulative <= budget);
    }
  }
});

test('a category shown nowhere for lack of budget is reported as omitted, not absent', async () => {
  const path = 'fixtures/verre-lunaire.md';
  const e = new ContextEngine({source: memorySource({[path]: lunarNote(false)}, 'v1'), projectMap: {projects: [{id: 'v', name: 'Verre lunaire', notes: [path]}]}, framing: 'text-only'});
  await e.refresh();
  // Without the seed (plain N1), the volume of blockers/constraints evicts the rest.
  const plain = e.getContext({projectId: 'v', visible: () => true, budget: 900});
  assert.equal(plain.next_actions, undefined);
  assert.ok(plain.omitted.next_actions >= 1 || plain.omitted.status >= 1);
  const seeded = e.getContext({projectId: 'v', visible: () => true, budget: 900, seed: ['blockers', 'constraints', 'status', 'next_actions', 'decisions']});
  assert.ok(seeded.blockers.length >= 1 && seeded.constraints.length >= 1 && seeded.status.length >= 1 && seeded.next_actions.length === 1);
});

const lunarEngine = async () => {
  const path = 'fixtures/verre-lunaire.md';
  const e = new ContextEngine({source: memorySource({[path]: lunarNote(false)}, 'v1'), projectMap: {projects: [{id: 'verre-lunaire', name: 'Verre lunaire', notes: [path]}]}, framing: 'text-only'});
  await e.refresh();
  return {e, path};
};

test('tight budget: a known contradiction cut for budget never yields a settled decision', async () => {
  const {e} = await lunarEngine();
  const r = await e.resume({projectId: 'verre-lunaire', question: 'On reprend Verre lunaire', visible: () => true, budget: 1000});
  assert.ok(r.n1.omitted.contradictions >= 1);
  assert.equal(r.coverage.categories.decision, 'contradiction_not_shown');
  assert.equal(r.coverage.level, 'insufficient');
  const x = r.coverage.expand_by_category.find(x => x.category === 'decision');
  assert.equal(x.tool, 'project_resume');
  // nothing is left under the same cap: said explicitly, no extra budget invented
  assert.equal(x.unavailable, 'remaining_budget_too_small');
  assert.ok(x.remaining < 600 && x.args.budget === 1000);
  assert.equal(r.tokens.response, mcpSize(r, 'text-only'));
  assert.ok(r.coverage.expand_by_category.length > 1);
  for (const step of r.coverage.expand_by_category) {
    assert.equal(step.unavailable, 'remaining_budget_too_small');
    assert.equal(step.remaining, r.tokens.budget - r.tokens.cumulative);
  }
  // priorities under a tight budget: blockers and constraints first, then categories
  assert.ok(r.n1.blockers.length >= 1 && r.n1.constraints.length >= 1);
});

test('omitted category in project_resume, then its expansion followed through the tools adapter', async () => {
  const {e, path} = await lunarEngine();
  const tools = new ContextTools(e, {authorize: () => p => p === path});
  const actor = {id: 'r', scopes: ['read']};
  const first = await tools.call(actor, 'project_resume', {project_id: 'verre-lunaire', question: 'On reprend Verre lunaire', budget: 1500, spent: 600});
  assert.equal(first.coverage.categories.state, 'omitted_for_budget');
  assert.equal(first.coverage.categories.next, 'omitted_for_budget');
  assert.ok(first.n1.omitted.status >= 1 && first.n1.omitted.next_actions >= 1); // extracted items exist, not shown
  assert.equal(first.coverage.level, 'insufficient');
  const x = first.coverage.expand_by_category.find(x => x.category === 'state');
  assert.deepEqual(Object.keys(x.args).sort(), ['budget', 'project_id', 'question']); // gateway-compatible arguments
  assert.equal(x.spent_from, 'tokens.cumulative');
  assert.equal(x.unavailable, 'remaining_budget_too_small'); // the 1500 cap is spent
  // The client extends to the owner's 3000 cap and passes the real cumulative spend.
  const next = await tools.call(actor, x.tool, {...x.args, budget: 3000, spent: first.tokens.cumulative});
  assert.deepEqual(Object.keys(next.coverage.categories), ['state']);
  assert.equal(next.coverage.categories.state, 'attested');
  assert.ok(next.n1.status.some(s => !s.derived && /prototype de lampe/.test(s.t)));
  assert.equal(next.tokens.spent_before, first.tokens.cumulative);
  assert.equal(next.tokens.cumulative, mcpSize(next, 'text-only') + first.tokens.cumulative);
  assert.ok(next.tokens.cumulative <= 3000);
});

test('no extracted evidence is not proof of absence: search stays a lead, never attested', async () => {
  const path = 'fixtures/prose.md';
  const note = '# Lampe\n\n## Atelier — 2026-01-03\n\nLe four tourne bien depuis lundi et il faudra encore polir les verres avant la foire.\n';
  const e = new ContextEngine({source: memorySource({[path]: note}, 'v1'), projectMap: {projects: [{id: 'lampe', name: 'Lampe', notes: [path]}]}, framing: 'text-only'});
  await e.refresh();
  const r = await e.resume({projectId: 'lampe', question: 'prochaine étape', visible: () => true, budget: 1500});
  assert.match(r.coverage.categories.next, /^no_extracted_evidence/);
  assert.notEqual(r.coverage.categories.next, 'attested');
  assert.notEqual(r.coverage.level, 'full');
});
