import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {ApprovedVaultMemory} from '../src/home-documentary-memory.mjs';
import {documentaryConfig, documentaryReader} from '../src/home-documentary-profile.mjs';
import {openHomeLocalVaultSnapshot} from '../src/home-local-vault.mjs';
import {HomeSnapshotService} from '../src/home-snapshot-service.mjs';
import {vaultSpecs} from '../src/home-documentary-memory.mjs';

const sha = v => createHash('sha256').update(v).digest('hex');
const cloud = {clientId: 'nomade-home-chatgpt', redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect'};
const NOTE = 'Private/Journal.md', HIDDEN = 'Private/Infrastructure.md';
const proposalId = '00000000-0000-4000-8000-000000000009';

async function snapshot(base, name, {commit, activation, marker, tamper = false, receipts = []}) {
  const root = join(base, name);
  await mkdir(join(root, 'notes', 'Private'), {recursive: true, mode: 0o700}); await chmod(root, 0o700);
  const files = {[NOTE]: `# Journal ${marker}\n`, [HIDDEN]: '# Infra fictive\n'}, notes = [];
  for (const [p, t] of Object.entries(files)) { await writeFile(join(root, 'notes', p), t); notes.push({path: p, sha256: sha(t), bytes: Buffer.byteLength(t)}); }
  const cfg = {root, commit, activation};
  for (const [key, file, data] of [['manifestSha256', 'manifest.json', {commit, notes}], ['projectMapSha256', 'project-map.json', {schema_version: 1, approved_commit: commit, projects: [{id: 'fixture', name: 'Recette', notes: [NOTE, HIDDEN]}]}],
    ['policySha256', 'mcp-policy.json', {approved_commit: commit, root_tree: sha(marker).slice(0, 40), withheld_paths: [HIDDEN], nrp: {schema: 1, receipts}}]]) { const text = JSON.stringify(data); cfg[key] = sha(text); await writeFile(join(root, file), text); }
  if (tamper) cfg.policySha256 = 'f'.repeat(64);
  return documentaryConfig({documentary: cfg}, cloud);
}

// A generation like Home builds it (reader, map, pins, consent), minus the HTTP/OAuth layer.
const makeOpen = () => async profile => {
  const snap = await openHomeLocalVaultSnapshot(profile.root, {pin: profile, serviceOwnership: false});
  const memory = new ApprovedVaultMemory(snap.reader, {projectMap: snap.projectMap, readerIds: [documentaryReader]});
  return {generation: {commit: profile.commit, rootTree: (await snap.reader.snapshot()).rootTree}, assertPins: () => snap.assertPins(), toolSpecs: vaultSpecs, memory,
    documentary: {reader: snap.reader, projectMap: snap.projectMap},
    authenticateRequest: async req => (req.token === 'ok' ? {id: documentaryReader, clientId: cloud.clientId, scopes: ['read']} : null)};
};

async function world(t, {enabled = true} = {}) {
  const base = await mkdtemp(join(tmpdir(), 'nomade-home-refresh-'));
  t.after(() => rm(base, {recursive: true, force: true}));
  const p1 = await snapshot(base, 's1', {commit: 'a'.repeat(40), activation: '1'.repeat(32), marker: 'un'});
  const p2 = await snapshot(base, 's2', {commit: 'b'.repeat(40), activation: '2'.repeat(32), marker: 'deux',
    receipts: [{proposal_id: proposalId, agent: 'nomade-chatgpt-proposer', state: 'published'}]});
  const file = {current: p1}; // the owner-protected profile file
  const stateFile = join(base, 'refresh-state.json');
  let clock = Date.parse('2026-11-30T12:00:00Z');
  const make = (over = {}) => new HomeSnapshotService({readProfile: async () => file.current, openGeneration: makeOpen(), stateFile, enabled, now: () => new Date(clock), ...over});
  const order = (over = {}) => ({schema_version: 1, action: 'refresh', from_activation: p1.activation, to_activation: p2.activation, nonce: 'nonce-' + Math.random().toString(36).slice(2, 12) + 'abcdef', issued_at: new Date(clock).toISOString(), expires_at: new Date(clock + 600000).toISOString(), ...over});
  const asked = async (svc, tool = 'vault_bootstrap_memory', args = {}) => { const f = svc.facade(); const actor = await f.authenticateRequest({token: 'ok'}); return f.memory.call(actor, tool, args); };
  return {base, p1, p2, file, stateFile, make, order, asked, tick: ms => { clock += ms; }};
}

test('refresh is OFF by default; without an owner order nothing moves', async t => {
  const w = await world(t, {enabled: false});
  const svc = w.make(); await svc.start();
  assert.equal((await w.asked(svc)).commit_sha, 'a'.repeat(40));
  w.file.current = w.p2;
  await assert.rejects(svc.applyOrder(w.order()), {status: 403});
  assert.equal((await w.asked(svc)).commit_sha, 'a'.repeat(40));
  assert.equal(await svc.verify(), false, 'the protected profile changed without an order: stop serving');
  await assert.rejects(w.asked(svc), {status: 503});
});

test('owner order: whole generation swaps atomically, requests stay on one generation, consent moves, replay refused', async t => {
  const w = await world(t);
  const svc = w.make(); await svc.start();
  assert.equal(svc.consent(), w.p1.consent);
  assert.equal(svc.current().receipts.has(proposalId), false);
  const f = svc.facade(), before = await f.authenticateRequest({token: 'ok'});
  w.file.current = w.p2; // the owner changes the protected profile first, then orders the refresh
  const o = w.order();
  assert.equal((await svc.applyOrder(o)).commit, 'b'.repeat(40));
  // The request authenticated before the swap still reads the generation it started on; new ones see the new one.
  assert.equal((await f.memory.call(before, 'vault_bootstrap_memory', {})).commit_sha, 'a'.repeat(40));
  assert.equal((await w.asked(svc)).commit_sha, 'b'.repeat(40));
  assert.equal(svc.consent(), w.p2.consent, 'consent is the new generation\'s, never carried over');
  assert.notEqual(w.p1.consent, w.p2.consent);
  assert.deepEqual([svc.current().commit, svc.current().rootTree], ['b'.repeat(40), sha('deux').slice(0, 40)]);
  assert.equal(svc.current().receipts.get(proposalId).state, 'published');
  await assert.rejects(svc.applyOrder(o), {status: 409});
  const state = JSON.parse(await readFile(w.stateFile, 'utf8'));
  assert.deepEqual([state.current.activation, state.previous.activation, state.pending, state.orders.length], [w.p2.activation, w.p1.activation, null, 1]);
  assert.equal((await stat(w.stateFile)).mode & 0o077, 0);
  assert.ok(!(await readFile(w.stateFile, 'utf8')).includes(w.p2.root), 'state keeps no path or content');
});

test('refusals leave the served generation untouched and the state clean', async t => {
  const w = await world(t);
  const svc = w.make(); await svc.start();
  const served = async () => (await w.asked(svc)).commit_sha;
  // Protected file not changed by the owner: the order alone is worth nothing.
  await assert.rejects(svc.applyOrder(w.order()), {status: 409});
  w.file.current = w.p2;
  for (const [label, bad] of [['unknown key', {...w.order(), extra: 1}], ['wrong from', w.order({from_activation: '9'.repeat(32)})], ['wrong to', w.order({to_activation: '9'.repeat(32)})],
    ['expired', w.order({expires_at: new Date(Date.parse('2026-11-30T11:00:00Z')).toISOString()})], ['too long', w.order({expires_at: new Date(Date.parse('2026-11-30T14:00:00Z')).toISOString()})],
    ['not a refresh', w.order({action: 'rollback'})], ['bad nonce', w.order({nonce: 'x'})]]) {
    await assert.rejects(svc.applyOrder(bad), e => e.status === 400 || e.status === 409, label);
    assert.equal(await served(), 'a'.repeat(40), label);
  }
  // A candidate whose pins do not verify is never served.
  const tampered = await snapshot(w.base, 's3', {commit: 'c'.repeat(40), activation: '3'.repeat(32), marker: 'trois', tamper: true});
  w.file.current = tampered;
  await assert.rejects(svc.applyOrder(w.order({to_activation: tampered.activation})), /fingerprint|refused|pin/i);
  assert.equal(await served(), 'a'.repeat(40));
  const state = JSON.parse(await readFile(w.stateFile, 'utf8'));
  assert.deepEqual([state.current.activation, state.pending], [w.p1.activation, null]);
  assert.equal(svc.consent(), w.p1.consent);
});

test('restart is deterministic and fail-closed; an interrupted refresh is completed, never half-applied', async t => {
  const w = await world(t);
  const first = w.make(); await first.start();
  w.file.current = w.p2; await first.applyOrder(w.order());
  // Restart with the profile the owner left: serves the recorded generation.
  const again = w.make(); await again.start();
  assert.equal((await w.asked(again)).commit_sha, 'b'.repeat(40));
  // The file no longer matches what is recorded (stale or foreign edit): refuse to serve.
  w.file.current = w.p1;
  await assert.rejects(w.make().start(), /does not match/);
  // ...unless the owner explicitly adopts exactly that activation.
  await w.make().start({adopt: w.p1.activation});
  // Interrupted refresh: intent written, swap done, crash before the final state write.
  const w2 = await world(t);
  const s = w2.make(); await s.start();
  const st = JSON.parse(await readFile(w2.stateFile, 'utf8'));
  await writeFile(w2.stateFile, JSON.stringify({...st, pending: {from: w2.p1.activation, to: w2.p2.activation, nonce: 'nonce-interrupted-abcdef'}}), {mode: 0o600});
  w2.file.current = w2.p2;
  const recovered = w2.make(); await recovered.start();
  assert.equal((await w2.asked(recovered)).commit_sha, 'b'.repeat(40));
  // Malformed or permissive state is refused.
  await writeFile(w2.stateFile, '{"x":1}', {mode: 0o600});
  await assert.rejects(w2.make().start(), /malformed/);
  await writeFile(w2.stateFile, JSON.stringify(st), {mode: 0o644}); await chmod(w2.stateFile, 0o644);
  await assert.rejects(w2.make().start(), /not private/);
});

test('rollback needs its own order, the previous profile restored by the owner, and re-verifies the previous pins', async t => {
  const w = await world(t);
  const svc = w.make(); await svc.start();
  w.file.current = w.p2; await svc.applyOrder(w.order());
  await assert.rejects(svc.rollback({nonce: 'rollback-nonce-abcdef12', expected: w.p1.activation}), {status: 409}, 'profile file still holds the new activation');
  w.file.current = w.p1;
  const back = await svc.rollback({nonce: 'rollback-nonce-abcdef12', expected: w.p1.activation});
  assert.equal(back.commit, 'a'.repeat(40));
  assert.equal(svc.consent(), w.p1.consent);
  assert.equal((await w.asked(svc)).commit_sha, 'a'.repeat(40));
  await assert.rejects(svc.rollback({nonce: 'rollback-nonce-abcdef12', expected: w.p1.activation}), {status: 409});
  // The rolled-back-from snapshot is gone: a later drift of the served one stops serving.
  await writeFile(join(w.p1.root, 'project-map.json'), '{"tampered":true}');
  assert.equal(await svc.verify(), false);
  await assert.rejects(w.asked(svc), {status: 503});
});

test('the real Home Context gateway is a generation: N0/Context untouched, in-flight request finishes on its own generation', async t => {
  const {openHomeContextGateway} = await import('../src/home-context-gateway.mjs');
  const w = await world(t);
  const idx = join(w.base, 'index'); await mkdir(idx, {mode: 0o700}); await chmod(idx, 0o700);
  const open = async (profile, {isRetired}) => openHomeContextGateway({profile, indexDirectory: idx, serviceOwnership: false,
    // Current generation: strictly the protected file. Retired generation: only to finish what it already accepted.
    readProfile: async () => (isRetired() ? profile : w.file.current),
    authenticateRequest: async req => (req.token === 'ok' ? {id: documentaryReader, clientId: cloud.clientId, scopes: ['read']} : null)});
  const svc = w.make({openGeneration: open}); await svc.start();
  const f = svc.facade();
  const inflight = await f.authenticateRequest({token: 'ok'});
  const map = async actor => (await f.memory.call(actor, 'vault_bootstrap_memory', {mode: 'project_map'})).commit_sha;
  assert.equal(await map(inflight), 'a'.repeat(40));
  w.file.current = w.p2;
  await svc.applyOrder(w.order());
  assert.equal(await map(inflight), 'a'.repeat(40), 'accepted before the swap, answered by its own generation');
  assert.equal(await map(await f.authenticateRequest({token: 'ok'})), 'b'.repeat(40));
  assert.deepEqual(Object.keys(f.toolSpecs).sort().filter(n => n.startsWith('project_')).length > 0, true, 'Context tools still served');
  assert.equal(svc.current().commit, 'b'.repeat(40));
});

test('owner UI source: documentary() follows the served generation after a refresh and exposes only reader and map', async t => {
  const {openHomeContextGateway} = await import('../src/home-context-gateway.mjs');
  const w = await world(t);
  const idx = join(w.base, 'index-ui'); await mkdir(idx, {mode: 0o700}); await chmod(idx, 0o700);
  const open = async (profile, {isRetired}) => openHomeContextGateway({profile, indexDirectory: idx, serviceOwnership: false,
    readProfile: async () => (isRetired() ? profile : w.file.current),
    authenticateRequest: async req => (req.token === 'ok' ? {id: documentaryReader, clientId: cloud.clientId, scopes: ['read']} : null)});
  const svc = w.make({openGeneration: open}); await svc.start();
  const before = svc.documentary();
  assert.equal(before.reader.commit, 'a'.repeat(40));
  assert.deepEqual(Object.keys(before).sort(), ['projectMap', 'reader']);
  assert.equal(Object.isFrozen(before), true);
  w.file.current = w.p2;
  await svc.applyOrder(w.order());
  assert.equal(svc.documentary().reader.commit, 'b'.repeat(40), 'the UI reads the NEW generation without restart');
  assert.equal(before.reader.commit, 'a'.repeat(40), 'a handle taken earlier stays on its own generation');
});

test('durable consent: conforming descendants keep the consent, an extension drops to strict, restart and rollback stay coherent', async t => {
  const {durableConfig, durableConsent, readPerimeter} = await import('../src/home-durable-consent.mjs');
  const base = await mkdtemp(join(tmpdir(), 'nomade-home-durable-'));
  t.after(() => rm(base, {recursive: true, force: true}));
  const DIR = '01_Inbox/AI_Reports/fixture/', REPORT = DIR + 'rpt-fixture-20261130-aaaaaaaa.md', DIGEST = DIR + 'Synthese_Rapports_IA.md';
  async function snap(name, {commit, activation, marker = 'un', reports = false, extra = false}) {
    const root = join(base, name);
    await mkdir(join(root, 'notes', 'Private'), {recursive: true, mode: 0o700}); await mkdir(join(root, 'notes', DIR), {recursive: true, mode: 0o700}); await chmod(root, 0o700);
    const files = {[NOTE]: `# Journal ${marker}\n`, [HIDDEN]: '# Infra fictive\n', ...(reports ? {[REPORT]: '# Rapport\n', [DIGEST]: '# Synthèse\n'} : {}), ...(extra ? {'02_Projets/Nouveau.md': '# Nouveau\n'} : {})};
    const notes = [];
    for (const [p, text] of Object.entries(files)) { await mkdir(join(root, 'notes', p, '..'), {recursive: true}); await writeFile(join(root, 'notes', p), text); notes.push({path: p, sha256: sha(text), bytes: Buffer.byteLength(text)}); }
    const served = Object.keys(files).filter(p => p !== HIDDEN);
    const cfg = {root, commit, activation};
    for (const [key, file, data] of [['manifestSha256', 'manifest.json', {commit, notes}], ['projectMapSha256', 'project-map.json', {schema_version: 1, approved_commit: commit, projects: [{id: 'fixture', name: 'Recette', notes: served.slice(0, 6)}]}],
      ['policySha256', 'mcp-policy.json', {approved_commit: commit, root_tree: sha(name).slice(0, 40), withheld_paths: [HIDDEN], derived_paths: reports ? [DIGEST] : [], policy_version: 'p1'}]]) { const text = JSON.stringify(data); cfg[key] = sha(text); await writeFile(join(root, file), text); }
    return documentaryConfig({documentary: cfg}, cloud);
  }
  const anchor = await snap('a', {commit: 'a'.repeat(40), activation: '1'.repeat(32)});
  const conforming = await snap('c', {commit: 'c'.repeat(40), activation: '3'.repeat(32), reports: true});
  const extended = await snap('e', {commit: 'e'.repeat(40), activation: '4'.repeat(32), reports: true, extra: true});
  const descendant = async (_a, c) => c !== 'f'.repeat(40);
  const cfg = durableConfig({enabled: true, anchor: anchor.commit, version: 'd1', reports_dirs: [DIR]});
  const file = {current: anchor}, stateFile = join(base, 'refresh-state.json');
  let clock = Date.parse('2026-11-30T12:00:00Z');
  const make = () => new HomeSnapshotService({readProfile: async () => file.current, openGeneration: makeOpen(), stateFile, enabled: true, now: () => new Date(clock), durable: {config: cfg, cloud, descendant}});
  const order = (from, to) => ({schema_version: 1, action: 'refresh', from_activation: from.activation, to_activation: to.activation, nonce: 'n' + Math.random().toString(36).slice(2, 14) + 'abcdefgh', issued_at: new Date(clock).toISOString(), expires_at: new Date(clock + 600000).toISOString()});
  const durable = durableConsent({cloud, config: cfg, perimeter: await readPerimeter(anchor.root, cfg.reportsDirs)});

  // The first durable generation must be the approved anchor.
  file.current = conforming;
  await assert.rejects(make().start(), /anchor/);
  file.current = anchor;
  let svc = make(); await svc.start();
  assert.equal(svc.consent(), durable);
  assert.notEqual(svc.consent(), anchor.consent, 'the durable consent is not the per-generation one');
  // Two conforming publications in a row: same consent, no re-consent.
  file.current = conforming; await svc.applyOrder(order(anchor, conforming));
  assert.equal(svc.consent(), durable); assert.deepEqual(svc.assessment(), {durable: true, reasons: []});
  const state = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(state.current.consent, durable, 'the runner reads the effective consent from the durable state');
  assert.equal(state.durable.anchor, anchor.commit);
  // Restart: still coherent, the recorded perimeter is used (the anchor directory could be gone).
  svc = make(); await svc.start();
  assert.equal(svc.consent(), durable);
  // An extension (new base note) is never carried over: strict consent of that generation, owner decision needed.
  file.current = extended; await svc.applyOrder(order(conforming, extended));
  assert.equal(svc.consent(), extended.consent);
  assert.ok(svc.assessment().reasons.includes('base_notes_changed'));
  // Rollback to the conforming generation restores the durable consent (revoked grants live in the OAuth store, untouched here).
  file.current = conforming;
  await svc.rollback({nonce: 'rollback-' + Math.random().toString(36).slice(2, 12) + 'abcd', expected: conforming.activation});
  assert.equal(svc.consent(), durable);
  // A restart on the extended generation does not bring the durable consent back either.
  file.current = extended; await svc.applyOrder(order(conforming, extended));
  svc = make(); await svc.start();
  assert.equal(svc.consent(), extended.consent);
  // A tampered recorded anchor refuses to serve.
  const bad = JSON.parse(await readFile(stateFile, 'utf8')); bad.durable.anchor = 'f'.repeat(40);
  await writeFile(stateFile, JSON.stringify(bad), {mode: 0o600});
  await assert.rejects(make().start(), /does not match/);

  const nativeState = join(base, 'native-refresh-state.json');
  const makeNative = () => new HomeSnapshotService({readProfile: async () => file.current, openGeneration: makeOpen(),
    stateFile:nativeState, enabled:true, now:()=>new Date(clock), nativeReports:{clients:{chatgpt:cloud},descendant}});
  file.current = anchor;
  let native = makeNative();
  await native.start({proposalConsent:anchor.consent});
  const originalConsent = native.consent(), originalReaderConsent = native.consentFor('chatgpt');
  assert.equal(native.assessment().durable,true);
  file.current = conforming;
  await native.applyOrder(order(anchor,conforming));
  assert.equal(native.consent(),originalConsent,'publishing reports keeps proposal and unified grants valid');
  assert.equal(native.consentFor('chatgpt'),originalReaderConsent);
  native = makeNative();
  await native.start({proposalConsent:anchor.consent});
  assert.equal(native.consent(),originalConsent,'restarting does not change the authorized perimeter');
  file.current = extended;
  await native.applyOrder(order(conforming,extended));
  assert.notEqual(native.consent(),originalConsent,'a new base document requires new consent');
  assert.notEqual(native.consentFor('chatgpt'),originalReaderConsent);
});
