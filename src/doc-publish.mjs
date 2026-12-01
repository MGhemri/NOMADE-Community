import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import {projectSanitizedNote, safeReadSourceFile} from './home-documentary-source.mjs';
import {openHomeLocalVaultSnapshot} from './home-local-vault.mjs';
import {DocJournal} from './doc-journal.mjs';
import {assertDisjoint, withDocLock} from './doc-lock.mjs';
import {validatePolicy} from './doc-applier.mjs';
import {receiptsFromJournal, validateNrpPolicy} from './home-nrp-policy.mjs';
import {attestMoves, readOwnerRecords} from './owner-records.mjs';
import {parseReportNote, reportId} from './doc-report.mjs';
import {parseProjectInit, projectExists, projectInitPrefix} from './project-init.mjs';
import {MAX_APPROVED_NOTES} from './home-documentary-reader.mjs';

// Controlled publication: builds a NEW pinned documentary snapshot candidate
// from the previous one plus the reports the applicator journaled as applied,
// then swaps a `current` pointer atomically with a one-step rollback. It never
// edits an existing snapshot or the vault. The revision is a REAL commit of the
// reference documentary repository, verified with git, never a made-up id.
const exec = promisify(execFile);
const sha256 = b => createHash('sha256').update(b).digest('hex');
const gitBlob = b => createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b])).digest('hex');
const json = v => JSON.stringify(v);
const hex40 = /^[a-f0-9]{40}$/;
export const DIGEST_NAME = 'Synthese_Rapports_IA.md';
export const MAX_DIGEST_BYTES = 24576;
const FUTURE_SKEW_MS = 10 * 60 * 1000;
const SECTIONS = [['decisions', 'Décisions', 'Décision : '], ['blockers', 'Blocages', 'Blocage : '], ['next_actions', 'Prochaines actions', '[ ] '], ['completed', 'Travaux réalisés', '[x] ']];

// Real commit/tree of the approved documentary repository; every retained report
// must be present there with identical bytes.
export async function verifyGitReference({repoDir, commit, files}) {
  if (!hex40.test(commit ?? '')) throw Error('Explicit 40-hex reference commit required');
  const git = async (...args) => (await exec('git', ['-C', repoDir, ...args], {maxBuffer: 1 << 20})).stdout.trim();
  const found = await git('rev-parse', '--verify', `${commit}^{commit}`).catch(() => null);
  if (found !== commit) throw Error('Reference commit not found');
  const rootTree = await git('rev-parse', `${commit}^{tree}`);
  for (const f of files) {
    const out = await git('ls-tree', commit, '--', f.path);
    const m = /^100(?:644|755) blob ([a-f0-9]{40})\t/.exec(out);
    if (!m || m[1] !== gitBlob(f.raw)) throw Object.assign(new Error('Report is not part of the reference commit'), {code: 'NOT_IN_REFERENCE', path: f.path});
  }
  return {commit, rootTree};
}

function digestFor(project, reports, receivedOf) {
  const byId = new Map(reports.map(r => [r.id, r]));
  const ignored = [], replaced = new Set();
  // Whole-report replacement is a schema 1 notion; schema 2 supersession is targeted per key
  // and resolved by the Context engine from the report notes themselves (NRP-lite).
  for (const r of reports) for (const old of r.report.schema_version === 2 ? [] : r.report.supersedes) {
    const s = byId.get(old);
    if (s && s.report.project_id === r.report.project_id && s.report.mission === r.report.mission && s.agent === r.agent && r.report.revision > s.report.revision) replaced.add(old);
    else ignored.push({by: r.id, target: old, reason: s ? 'not_same_mission_agent_or_older_revision' : 'unknown_report'});
  }
  const ordered = [...reports].sort((a, b) => b.received.seq - a.received.seq);
  const live = ordered.filter(r => !replaced.has(r.id));
  const tag = r => `(rapport ${r.id.slice(0, 8)}, ${r.agent}, reçu ${receivedOf(r).slice(0, 10)}${r.futureDated ? ', date déclarée non fiable' : ''})`;
  const head = ['---', `title: Synthèse des rapports IA — ${project}`, 'type: ai-report-digest', 'generated: true', `project: ${project}`,
    `reports: ${ordered.map(r => r.id).join(',')}`, `replaced: ${[...replaced].join(',')}`, `ignored_supersedes: ${ignored.length}`, 'trust: agent_claim', '---', '',
    `# Synthèse des rapports IA ${project}`, '', 'Document généré. Chaque ligne est une déclaration d’agent, pas une preuve ; vérifier la source avant toute décision. Ordre : réception par le journal, jamais la date déclarée.'];
  const tail = ['', '## Rapports sources', '', ...ordered.map(r => `- ${r.id} ${r.path}${replaced.has(r.id) ? ' (remplacé)' : ''}`)];
  if (ignored.length) tail.push('', '## Remplacements ignorés', '', ...ignored.map(i => `- ${i.by} → ${i.target} : ${i.reason}`));
  const omitted = [];
  const body = [];
  const blocks = live.map(r => ({r, lines: [`État : ${r.report.summary} ${tag(r)}`.replace(/^/, '- '),
    ...SECTIONS.flatMap(([field, , prefix]) => r.report[field].map(x => ({field, line: typeof x === 'string' ? `- ${prefix}${x} ${tag(r)}` : `- Décision [${x.key}] : ${x.text} ${tag(r)}`})))]}));
  const fixed = Buffer.byteLength([...head, ...tail].join('\n')) + 600;
  let size = fixed;
  const chosen = new Map(SECTIONS.map(([f]) => [f, []])), states = [];
  for (const {r, lines} of blocks) {
    const cost = lines.reduce((n, l) => n + Buffer.byteLength(typeof l === 'string' ? l : l.line) + 1, 0);
    if (size + cost > MAX_DIGEST_BYTES) { omitted.push(r.id); continue; }
    size += cost; states.push(lines[0]);
    for (const l of lines.slice(1)) chosen.get(l.field).push(l.line);
  }
  const out = [...head];
  if (states.length) out.push('', `## État — ${receivedOf(blocks[0].r).slice(0, 10)}`, '', ...states.map(s => s.replace(/^- /, '')).slice(0, 1), ...states.slice(1).map(s => s));
  for (const [field, heading] of SECTIONS) if (chosen.get(field).length) out.push('', `## ${heading}`, '', ...chosen.get(field));
  if (omitted.length) out.push('', '## Omissions', '', `Rapports non résumés faute de place (consulter les sources) : ${omitted.join(', ')}`);
  out.push(...tail);
  return {text: out.join('\n') + '\n', replaced: [...replaced], ignored, omitted};
}

// Owner records as published: unprovable moves are dropped (old path then answers like any
// unknown note) and a `keep` carries the kept text, so an arbitration survives retention: once
// its versions leave the projection, the owner value still stands and later agent values
// contest it instead of replacing it silently.
//
// kept_text never discloses a withheld or never-served source: it is extracted only from a kept
// report SERVED by this generation (carried and not withheld), or carried forward from the base
// generation's record when the source is withheld in neither generation. Releasing withheld
// content would be a separate, explicit owner act, never an effect of `keep`.
export function attestOwnerRecords(records, {baseServed, served, reportsById, baseAttested = [], baseArbitrations = [], withheld = new Set()}) {
  if (!records) return null;
  const same = (x, a) => x.project === a.project && x.key === a.key && x.keep === a.keep && x.decision === 'keep' && x.versions.join() === a.versions.join();
  const arbitrations = (records.arbitrations ?? []).map(a => {
    if (a.decision !== 'keep') return a;
    const source = reportsById.get(a.keep);
    // kept_text is derived attestation, never trusted from the editable owner input.
    const {kept_text: _unattestedText, ...record} = a;
    if (!source || withheld.has(source.path)) return record;
    const kept = source.report;
    const fresh = served.has(source.path) && kept.schema_version === 2 && kept.project_id === a.project ? kept.decisions.find(d => d.key === a.key)?.text : undefined;
    const carried = baseArbitrations.find(x => same(x, a))?.kept_text;
    const text = fresh ?? carried;
    return text ? {...record, kept_text: text} : record;
  });
  const moves = attestMoves(records.moves, {previousServed: baseServed, previousAttested: baseAttested, served});
  return {schema: 1, arbitrations, moves};
}

export async function buildSnapshotCandidate({baseDir, basePin, vaultRoot, stateDir, outDir, policy, reference, now = () => new Date()}) {
  validatePolicy(policy);
  const pub = policy.publication;
  if (!pub) throw Error('Publication policy required');
  if (!reference || typeof reference.verify !== 'function') throw Error('Verifiable reference required');
  await assertDisjoint(baseDir, vaultRoot); await assertDisjoint(stateDir, vaultRoot);
  await openHomeLocalVaultSnapshot(baseDir, {pin: basePin});
  const read = async name => JSON.parse((await safeReadSourceFile(baseDir, name, 65536)).text);
  const [manifest, map, basePolicy] = await Promise.all([read('manifest.json'), read('project-map.json'), read('mcp-policy.json')]);
  const events = await new DocJournal(stateDir, {now}).read();
  const applied = new Map();
  for (const e of events) if (e.type === 'applied' || e.type === 'recovered') applied.set(e.proposal_id, e);
  // A report whose depositor was revoked while it was being applied stays in the vault inbox for the owner, never in a published digest.
  for (const e of events) if (e.type === 'revoked_during_apply') applied.delete(e.proposal_id);
  const reportDirs = pub.projects.map(p => policy.projects[p].reports_dir);
  const baseWithheld = new Set(basePolicy.withheld_paths);
  // Projection retention: previous report/digest notes of published projects are rebuilt, not carried over.
  const notes = new Map();
  for (const n of manifest.notes) {
    // Withholding is an explicit owner exclusion, not ordinary report retention.
    // Preserve its manifest entry so a later automatic cycle cannot silently re-serve it.
    if (reportDirs.some(d => n.path.startsWith(d)) && !baseWithheld.has(n.path)) continue;
    const f = await safeReadSourceFile(path.join(baseDir, 'notes'), n.path);
    if (f.sha256 !== n.sha256) throw Error('Base snapshot changed');
    notes.set(n.path, {path: n.path, raw: f.raw});
  }
  const projects = map.projects.map(p => ({...p, notes: p.notes.filter(n => !reportDirs.some(d => n.startsWith(d)))}));
  const projectProposals = new Set(), createdFiles = new Set();
  for (const e of applied.values()) {
    if (e.operation !== 'project-init') continue;
    const prior = projects.find(p => p.id === e.project);
    if (prior) {
      if (prior.notes.includes(e.path) && !baseWithheld.has(e.path)) projectProposals.add(e.proposal_id);
      continue;
    }
    const file = await safeReadSourceFile(vaultRoot, e.path);
    if (file.sha256 !== e.sha256) throw Error('Applied project changed after journaling');
    const created = parseProjectInit(projectInitPrefix + e.project + '.md', file.text);
    if (created.path !== e.path || projectExists(created, projects) || notes.has(created.path) || baseWithheld.has(created.path)) {
      throw Error('Applied project conflicts with the documentary map');
    }
    notes.set(created.path, {path: created.path, raw: file.raw});
    createdFiles.add(created.path);
    projects.push({id: created.id, name: created.name, status: 'active', notes: [created.path]});
    projectProposals.add(e.proposal_id);
  }
  const byProject = new Map();
  for (const e of applied.values()) {
    if (e.operation === 'project-init' || !pub.projects.includes(e.project)) continue;
    const f = await safeReadSourceFile(vaultRoot, e.path);
    if (f.sha256 !== e.sha256) throw Error('Applied report changed after journaling');
    const {report, agent} = parseReportNote(f.text);
    const received = {seq: e.seq, ts: e.ts};
    const futureDated = Date.parse(report.at) > Date.parse(e.ts) + FUTURE_SKEW_MS;
    (byProject.get(e.project) ?? byProject.set(e.project, []).get(e.project)).push({id: reportId(report), proposal: e.proposal_id, report, agent, path: e.path, raw: f.raw, received, futureDated});
  }
  const summary = [], added = [...createdFiles];
  // NRP-lite publication record: attested reception order (journal seq, newest first) of the
  // reports carried by this generation, and the proposals they publish.
  const carried = new Map(), reportsById = new Map();
  for (const [project, all] of byProject) {
    for (const r of all) reportsById.set(r.id, r);
    // A generated digest must not disclose the contents or identifiers of withheld reports.
    const retained = all.filter(r => !baseWithheld.has(r.path)).sort((a, b) => b.received.seq - a.received.seq).slice(0, pub.retain_per_project);
    const entry = projects.find(p => p.id === project);
    if (!entry) continue; // not in the approved map: nothing of it is carried, nothing is "published"
    carried.set(project, retained);
    const digestPath = `${policy.projects[project].reports_dir}${DIGEST_NAME}`;
    if (entry.notes.length >= 6) throw Object.assign(new Error('Project note list is full'), {code: 'project_notes_full', project});
    const d = digestFor(project, retained, r => r.received.ts);
    for (const r of retained) { notes.set(r.path, {path: r.path, raw: r.raw}); added.push(r.path); }
    notes.set(digestPath, {path: digestPath, raw: Buffer.from(d.text)}); added.push(digestPath);
    entry.notes.push(digestPath);
    summary.push({project, retained: retained.length, dropped_from_projection: all.length - retained.length, digest: digestPath, omitted: d.omitted, replaced: d.replaced, ignored_supersedes: d.ignored.length});
  }
  if (notes.size > MAX_APPROVED_NOTES) throw Object.assign(new Error('Manifest capacity exceeded'), {code: 'manifest_capacity'});
  const entries = [...notes.values()].sort((a, b) => a.path.localeCompare(b.path)).map(n => {
    projectSanitizedNote(n.raw.toString('utf8'), {redactInfrastructure: false});
    return {path: n.path, sha256: sha256(n.raw), bytes: n.raw.length, raw: n.raw};
  });
  const reportNotes = entries.filter(e => reportDirs.some(d => e.path.startsWith(d)) && !e.path.endsWith('/' + DIGEST_NAME));
  const {commit, rootTree} = await reference.verify([...reportNotes, ...entries.filter(e => createdFiles.has(e.path))]);
  if (commit === manifest.commit) throw Error('Reference commit must differ from the base snapshot');
  const withheld = basePolicy.withheld_paths.filter(p => notes.has(p));
  const servedNow = new Set([...notes.keys()].filter(p => !withheld.includes(p)));
  // Reception order and `published` only for reports actually SERVED (carried and not withheld).
  const reception = {}, publishedProposals = new Set(projectProposals);
  for (const [project, retained] of carried) {
    const served = retained.filter(r => servedNow.has(r.path));
    reception[project] = [...new Set(served.map(r => r.id))];
    for (const r of served) publishedProposals.add(r.proposal);
  }
  const baseRecord = validateNrpPolicy(basePolicy.nrp);
  // Owner records (arbitrations, attested moves) come only from the owner's private state,
  // written by scripts/nomade-owner-arbitrate.mjs; the pin of the policy covers them.
  const ownerRecords = attestOwnerRecords(await readOwnerRecords(stateDir), {
    // Old and new perimeters of a move must both be proven: the old path was a served
    // (non-withheld) note of the base generation, the new one is served by this generation.
    baseServed: new Set(manifest.notes.map(n => n.path).filter(p => !basePolicy.withheld_paths.includes(p))),
    served: servedNow,
    // Moves and kept texts the base generation's pinned record attested.
    baseAttested: baseRecord.ownerRecords.moves, baseArbitrations: baseRecord.ownerRecords.arbitrations,
    withheld: new Set([...basePolicy.withheld_paths, ...withheld]),
    reportsById});
  const nrp = validateNrpPolicy({schema: 1, ...(ownerRecords ? {owner_records: ownerRecords} : {}), reception: Object.fromEntries(Object.entries(reception).filter(([, ids]) => ids.length)),
    receipts: receiptsFromJournal(events, publishedProposals)});
  const files = {
    'manifest.json': json({commit, notes: entries.map(({path: p, sha256: s, bytes}) => ({path: p, sha256: s, bytes}))}),
    'project-map.json': json({schema_version: 1, approved_commit: commit, projects}),
    'mcp-policy.json': json({approved_commit: commit, root_tree: rootTree, withheld_paths: withheld,
      derived_paths: entries.filter(e => e.path.endsWith('/' + DIGEST_NAME)).map(e => e.path), policy_version: policy.version, reference_verified: true,
      nrp: {schema: 1, ...(nrp.raw.owner_records ? {owner_records: nrp.raw.owner_records} : {}), reception: nrp.raw.reception ?? {}, receipts: [...nrp.receipts].map(([proposal_id, r]) => ({proposal_id, agent: r.agent, state: r.state}))}})
  };
  await fs.mkdir(outDir, {mode: 0o700});
  for (const e of entries) { const t = path.join(outDir, 'notes', e.path); await fs.mkdir(path.dirname(t), {recursive: true, mode: 0o700}); await fs.writeFile(t, e.raw, {mode: 0o600, flag: 'wx'}); }
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(outDir, name), text, {mode: 0o600, flag: 'wx'});
  await fs.writeFile(path.join(outDir, 'READY'), commit + '\n', {mode: 0o600, flag: 'wx'});
  const pin = {commit, manifestSha256: sha256(Buffer.from(files['manifest.json'])), projectMapSha256: sha256(Buffer.from(files['project-map.json'])), policySha256: sha256(Buffer.from(files['mcp-policy.json']))};
  const check = await openHomeLocalVaultSnapshot(outDir, {pin});
  const baseMap = new Map(map.projects.map(p => [p.id, p.notes.join('|')]));
  return {pin, notes: entries.length, served: check.reader.list().notes.length, projects: summary,
    scope_delta: {added_paths: added, map_changes: projects.filter(p => baseMap.get(p.id) !== p.notes.join('|')).map(p => p.id), withheld_unchanged: withheld.length === basePolicy.withheld_paths.length}};
}

export const gitReference = ({repoDir, commit}) => ({verify: files => verifyGitReference({repoDir, commit, files})});

const RELEASE = /^releases\/[a-f0-9]{40}$/;
// The journal is the transaction log: `activating` (intent) -> pointer swap -> `activated`.
// Whatever the crash point, reconcile() restores a consistent previous/current pair.
async function reconcile(exportRoot, journal) {
  const events = await journal.read();
  const current = await fs.readlink(path.join(exportRoot, 'current')).catch(() => null);
  const last = [...events].reverse().find(e => e.type === 'activating' || e.type === 'activated' || e.type === 'rolled_back');
  if (last?.type === 'activating' && current === last.to) await journal.append('activated', {to: last.to, previous: last.from, recovered: true});
  return {current, events: await journal.read()};
}
const lastKnownPrevious = events => [...events].reverse().find(e => e.type === 'activated' || e.type === 'rolled_back');

async function swap(exportRoot, target, tmpName) {
  const tmp = path.join(exportRoot, tmpName);
  await fs.rm(tmp, {force: true});
  await fs.symlink(target, tmp);
  await fs.rename(tmp, path.join(exportRoot, 'current'));
}

export async function activateRelease({exportRoot, candidateDir, pin, now = () => new Date()}) {
  await fs.mkdir(exportRoot, {recursive: true, mode: 0o700});
  return withDocLock(exportRoot, async () => {
    const journal = new DocJournal(exportRoot, {now});
    const {current} = await reconcile(exportRoot, journal);
    // Revalidate at activation time: the exact pinned candidate, nothing else.
    if (!hex40.test(pin?.commit ?? '')) throw Error('Pinned revision required');
    const ready = (await safeReadSourceFile(candidateDir, 'READY', 64)).text.trim();
    if (ready !== pin.commit) throw Error('Candidate revision does not match its pin');
    await openHomeLocalVaultSnapshot(candidateDir, {pin});
    if (current !== null && !RELEASE.test(current)) throw Error('Unexpected current pointer');
    const to = `releases/${pin.commit}`;
    await fs.mkdir(path.join(exportRoot, 'releases'), {recursive: true, mode: 0o700});
    await fs.rename(candidateDir, path.join(exportRoot, to));
    await journal.append('activating', {from: current, to});
    await swap(exportRoot, to, '.current.tmp');
    await journal.append('activated', {to, previous: current});
    return {revision: pin.commit, previous: current ? path.basename(current) : null};
  });
}

export async function rollbackRelease({exportRoot, now = () => new Date()}) {
  return withDocLock(exportRoot, async () => {
    const journal = new DocJournal(exportRoot, {now});
    const {current, events} = await reconcile(exportRoot, journal);
    const last = lastKnownPrevious(events);
    const previous = last?.type === 'activated' ? last.previous : last?.type === 'rolled_back' ? last.from : null;
    if (!previous || !RELEASE.test(previous) || !RELEASE.test(current ?? '')) throw Error('No previous release recorded');
    await fs.access(path.join(exportRoot, previous));
    await journal.append('activating', {from: current, to: previous});
    await swap(exportRoot, previous, '.current.rollback.tmp');
    await journal.append('rolled_back', {to: previous, from: current});
    return {to: path.basename(previous)};
  });
}
