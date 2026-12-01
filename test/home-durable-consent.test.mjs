import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {assessSuccessor, durableConfig, durableConsent, perimeterDigest, readPerimeter} from '../src/home-durable-consent.mjs';

const DIRS = ['01_Inbox/AI_Reports/atelier-lumen/'];
const cloud = {clientId: 'nomade-home-chatgpt', redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect'};
const A = 'a'.repeat(40);

async function snapshot(root, {reports = [], base = {'02_Projets/Atelier-Lumen.md': '1'.repeat(64)}, withheld = ['Private/Infrastructure.md'], projectId = 'atelier-lumen', policy = 'p1', digest = true, extraNote} = {}) {
  await mkdir(root, {recursive: true});
  const notes = Object.entries(base).map(([path, sha256]) => ({path, sha256, bytes: 5}));
  const rep = reports.map(n => DIRS[0] + n);
  if (digest && rep.length) rep.push(DIRS[0] + 'Synthese_Rapports_IA.md');
  for (const p of rep) notes.push({path: p, sha256: '2'.repeat(64), bytes: 5});
  if (extraNote) notes.push({path: extraNote, sha256: '3'.repeat(64), bytes: 5});
  await writeFile(join(root, 'manifest.json'), JSON.stringify({commit: A, notes}));
  await writeFile(join(root, 'project-map.json'), JSON.stringify({schema_version: 1, approved_commit: A, projects: [{id: projectId, name: 'Atelier Lumen', notes: [...Object.keys(base), ...rep, ...(extraNote ? [extraNote] : [])]}]}));
  await writeFile(join(root, 'mcp-policy.json'), JSON.stringify({approved_commit: A, root_tree: 'd'.repeat(40), withheld_paths: withheld, derived_paths: digest && rep.length ? [DIRS[0] + 'Synthese_Rapports_IA.md'] : [], policy_version: policy}));
}

test('durable consent: only descendants that add conforming reports and the derived digest keep the perimeter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'durable-'));
  try {
    await snapshot(join(dir, 'anchor'));
    await snapshot(join(dir, 'ok1'), {reports: ['rpt-atelier-lumen-20261130-aaaaaaaa.md']});
    await snapshot(join(dir, 'ok2'), {reports: ['rpt-atelier-lumen-20261130-aaaaaaaa.md', 'rpt-atelier-lumen-20261201-bbbbbbbb.md']});
    const anchor = await readPerimeter(join(dir, 'anchor'), DIRS);
    const verdict = async (name, descendant = true) => assessSuccessor({anchor, candidate: await readPerimeter(join(dir, name), DIRS), reportsDirs: DIRS, descendant});
    assert.deepEqual(await verdict('anchor'), {conforming: true, reasons: []});
    assert.equal((await verdict('ok1')).conforming, true);
    assert.equal((await verdict('ok2')).conforming, true, 'two consecutive conforming publications');
    // Same perimeter => same consent for every conforming generation; never the per-generation one.
    const cfg = durableConfig({enabled: true, anchor: A, version: 'd1', reports_dirs: DIRS});
    assert.equal(durableConsent({cloud, config: cfg, perimeter: anchor}), durableConsent({cloud, config: cfg, perimeter: await readPerimeter(join(dir, 'ok2'), DIRS)}));
    // Each of these needs a new owner decision.
    for (const [name, opts, reason] of [
      ['not-desc', {}, 'not_a_verified_descendant'],
      ['project', {projectId: 'autre-projet'}, 'projects_changed'],
      ['basechg', {base: {'02_Projets/Atelier-Lumen.md': '9'.repeat(64)}}, 'base_notes_changed'],
      ['newbase', {base: {'02_Projets/Atelier-Lumen.md': '1'.repeat(64), '02_Projets/Autre.md': '4'.repeat(64)}}, 'base_notes_changed'],
      ['withheld', {withheld: []}, 'withheld_changed'],
      ['policy', {policy: 'p2'}, 'policy_changed'],
      ['outside', {extraNote: '03_Archives/Nouveau.md'}, 'base_notes_changed'],
      ['badname', {reports: ['X.md']}, 'unapproved_report_path']
    ]) {
      await snapshot(join(dir, name), opts);
      const v = await verdict(name, name !== 'not-desc');
      assert.equal(v.conforming, false, name);
      assert.ok(v.reasons.includes(reason), name + ': ' + v.reasons.join());
    }
    assert.notEqual(perimeterDigest(anchor), perimeterDigest(await readPerimeter(join(dir, 'policy'), DIRS)));
  } finally { await rm(dir, {recursive: true, force: true}); }
});

test('durable consent configuration is exact and strict mode stays the default', () => {
  assert.equal(durableConfig(undefined), null);
  const ok = {enabled: true, anchor: A, version: 'd1', reports_dirs: DIRS};
  assert.ok(durableConfig(ok));
  for (const bad of [{...ok, enabled: false}, {...ok, anchor: 'x'}, {...ok, reports_dirs: ['02_Projets/']}, {...ok, reports_dirs: []}, {...ok, extra: 1}, {...ok, reports_dirs: ['01_Inbox/AI_Reports/../x/']}])
    assert.throws(() => durableConfig(bad), /Invalid durable/);
});

test('durable consent is distinct per reader identity (client, callback, activation) and stable for ChatGPT', async () => {
  const {durableConsent} = await import('../src/home-durable-consent.mjs');
  const config = {version: 'd1', anchor: 'a'.repeat(40), reportsDirs: ['01_Inbox/AI_Reports/x/']};
  const perimeter = {projects: [], withheld: [], base_notes: {}, policy_version: 'p1'};
  const chatgpt = {clientId: 'nomade-home-chatgpt', redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect'};
  const claude = {clientId: 'nomade-home-claude', redirectUri: 'https://claude.ai/api/mcp/auth_callback', activation: '1'.repeat(32)};
  const anti = {clientId: 'nomade-home-antigravity', redirectUri: 'https://antigravity.google/oauth-callback', activation: '2'.repeat(32)};
  const c = [chatgpt, claude, anti].map(cloud => durableConsent({cloud, config, perimeter}));
  assert.equal(new Set(c).size, 3, 'never shared across identities');
  assert.notEqual(durableConsent({cloud: {...claude, activation: '3'.repeat(32)}, config, perimeter}), c[1], 'the identity activation is part of the consent');
});
