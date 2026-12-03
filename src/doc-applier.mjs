import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {isInjection} from '../packages/nomade-context/src/markdown.mjs';
import {scan} from './memory.mjs';
import {DocJournal} from './doc-journal.mjs';
import {assertDisjoint, assertPrivateDir, withDocLock} from './doc-lock.mjs';
import {sealWriter} from './doc-writer-contract.mjs';
import {PROPOSAL_ROOT, REPORTS_ROOT, parseReportNote, reportId} from './doc-report.mjs';
import {safeReadSourceFile, validVaultRelPath, GOVERNANCE_PATHS} from './vault-sync-pilot.mjs';
import {HOME_PROPOSER_IDENTITIES, isHomeMemoryClient} from './home-agent-ids.mjs';
import {MAX_PROJECTS, SYSTEM_PROJECT_ID, validateProjectMap} from './project-map.mjs';
import {parseProjectInit, projectExists, projectInitPrefix} from './project-init.mjs';
import {MAX_APPROVED_BYTES, MAX_APPROVED_NOTES} from './home-documentary-reader.mjs';

// Create-only applicator: turns exported, owner-staged proposals into notes of
// a vault tree, under a policy the owner approved once. It never overwrites,
// never touches governance paths, never publishes. Anything outside the policy
// is rejected; anything ambiguous waits for an explicit owner decision bound to
// the exact content, agent, project and policy version.
const sha256 = b => createHash('sha256').update(b).digest('hex');
const gitBlobSha1 = b => createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b])).digest('hex');
const hex40 = /^[a-f0-9]{40}$/, hex64 = /^[a-f0-9]{64}$/;
const agentRe = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const uuidRe = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const slugRe = /^[a-z0-9][a-z0-9_-]{7,100}\.md$/;
const TERMINAL = new Set(['applied', 'recovered', 'duplicate', 'conflict', 'owner_rejected', 'revoked_during_apply']);
const RETRY = 'crash_before_write_retry_next_run';
export const REVIEW_REASONS = Object.freeze(['quota_exceeded', 'untrusted_instruction']);
// Authenticated author -> OAuth client, as bound by the proposal journal.
export const PROPOSER_IDENTITIES = Object.freeze({'chatgpt-vault-proposer': 'obs-vault-chatgpt-proposer', 'antigravity-vault-proposer': 'obs-vault-antigravity-proposer',
  'claude-vault-proposer': 'obs-vault-claude-proposer', ...HOME_PROPOSER_IDENTITIES});
const MANIFEST_KEYS = new Set(['exported_at', 'count', 'proposals']);
const ENTRY_KEYS = new Set(['seq', 'proposal_id', 'author_agent', 'oauth_client_id', 'target_path', 'base_commit_sha', 'bytes', 'sha256', 'git_blob_sha1', 'created_at', 'exported_file', 'grant_ref', 'consent_ref']);

export function validatePolicy(p) {
  const fail = why => { throw Error('Invalid documentary policy: ' + why); };
  if (!p || p.schema_version !== 1 || typeof p.version !== 'string' || !p.version || p.version.length > 64) fail('version');
  if (!p.agents || typeof p.agents !== 'object' || !p.projects || typeof p.projects !== 'object') fail('shape');
  for (const [project, cfg] of Object.entries(p.projects)) {
    if (project === SYSTEM_PROJECT_ID) fail('reserved system project ' + project);
    const dir = cfg?.reports_dir;
    if (typeof dir !== 'string' || !dir.startsWith(REPORTS_ROOT) || !dir.endsWith('/') || !validVaultRelPath(dir + 'x.md') || dir.includes('//')) fail('reports_dir of ' + project);
    if (GOVERNANCE_PATHS.has(dir.slice(0, -1) + '.md')) fail('governance');
  }
  for (const [agent, cfg] of Object.entries(p.agents)) {
    if (!agentRe.test(agent) || !Array.isArray(cfg.projects) || cfg.projects.some(x => !Object.hasOwn(p.projects, x))
      || !Number.isSafeInteger(cfg.max_per_day) || cfg.max_per_day < 1 || !Number.isSafeInteger(cfg.max_bytes_per_day) || cfg.max_bytes_per_day < 1) fail('agent ' + agent);
  }
  if (!Array.isArray(p.revoked_agents ?? []) || (p.revoked_agents ?? []).some(a => !agentRe.test(a))) fail('revoked_agents');
  const pub = p.publication;
  if (pub !== undefined && (!Array.isArray(pub.projects) || pub.projects.some(x => !Object.hasOwn(p.projects, x)) || !Number.isSafeInteger(pub.retain_per_project) || pub.retain_per_project < 1 || pub.retain_per_project > 30)) fail('publication');
  const creation = p.project_creation;
  if (creation !== undefined && (!creation || Object.keys(creation).some(key => !['agents','max_per_day','limits'].includes(key)) ||
      !Array.isArray(creation.agents) || new Set(creation.agents).size !== creation.agents.length ||
      creation.agents.some(agent => !Object.hasOwn(HOME_PROPOSER_IDENTITIES, agent)) ||
      !Number.isSafeInteger(creation.max_per_day) || creation.max_per_day < 1 || creation.max_per_day > 20 ||
      (creation.limits !== undefined && (!creation.limits || typeof creation.limits !== 'object' || Array.isArray(creation.limits) ||
        Object.entries(creation.limits).some(([agent, limit]) => !creation.agents.includes(agent) || !Number.isSafeInteger(limit) || limit < 1 || limit > 20))))) fail('project creation');
  return p;
}

// Default writer for fixtures and local trees: exclusive creation (hard link,
// no overwrite), no symlink along the path, file and directory fsync. The
// temporary name is chosen by the caller so recovery only ever removes its own.
export const fsWriter = root => ({
  async read(rel) {
    try { const n = await safeReadSourceFile(root, rel); return {sha256: n.sha256}; } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  },
  async createExclusive(rel, buffer, {tmpName}) {
    const rootReal = await fs.realpath(root);
    const parts = rel.split('/');
    let dir = rootReal;
    for (const part of parts.slice(0, -1)) {
      dir = path.join(dir, part);
      try { await fs.mkdir(dir, {mode: 0o700}); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      const st = await fs.lstat(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) throw Error('Unsafe target directory');
    }
    const target = path.join(dir, parts.at(-1));
    const tmp = path.join(dir, tmpName);
    await fs.rm(tmp, {force: true});
    const fh = await fs.open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try { await fh.writeFile(buffer); await fh.sync(); } finally { await fh.close(); }
    try { await fs.link(tmp, target); return {created: true}; }
    catch (e) { if (e.code === 'EEXIST') return {created: false}; throw e; }
    finally {
      await fs.unlink(tmp).catch(() => {});
      const d = await fs.open(dir, 'r').catch(() => null);
      if (d) { await d.sync().catch(() => {}); await d.close(); }
    }
  },
  async cleanTemp(rel, {tmpName}) {
    const dir = path.join(await fs.realpath(root), ...rel.split('/').slice(0, -1));
    const tmp = path.join(dir, tmpName);
    const st = await fs.lstat(tmp).catch(() => null);
    if (st?.isFile()) await fs.unlink(tmp);
  }
});

const day = ts => ts.slice(0, 10);
const tmpNameFor = pid => `.doc-${pid}.tmp`;

function strictManifest(m) {
  const fail = why => { throw Error('Invalid export manifest: ' + why); };
  if (!m || typeof m !== 'object' || Object.keys(m).some(k => !MANIFEST_KEYS.has(k)) || !Array.isArray(m.proposals) || m.proposals.length > 1000) fail('shape');
  if (m.count !== undefined && m.count !== m.proposals.length) fail('count');
  const ids = new Set(), seqs = new Set();
  for (const e of m.proposals) {
    if (!e || typeof e !== 'object' || Object.keys(e).some(k => !ENTRY_KEYS.has(k))) fail('entry keys');
    if (!uuidRe.test(e.proposal_id) || ids.has(e.proposal_id) || !Number.isSafeInteger(e.seq) || seqs.has(e.seq)) fail('ids');
    ids.add(e.proposal_id); seqs.add(e.seq);
    if (typeof e.target_path !== 'string' || !e.target_path.startsWith(PROPOSAL_ROOT) || !slugRe.test(e.target_path.slice(PROPOSAL_ROOT.length))) fail('target_path');
    const file = `${e.proposal_id}--${e.target_path.slice(PROPOSAL_ROOT.length)}`;
    if (e.exported_file !== file) fail('exported_file');
    if (!Number.isSafeInteger(e.bytes) || e.bytes < 1 || !hex64.test(e.sha256 ?? '') || !hex40.test(e.base_commit_sha ?? '')) fail('hashes');
    if ((e.grant_ref !== undefined && !hex64.test(e.grant_ref)) || (e.consent_ref !== undefined && !hex64.test(e.consent_ref)) || ((e.grant_ref === undefined) !== (e.consent_ref === undefined))) fail('grant proof');
  }
  return m.proposals;
}

export async function applyDocumentProposals({exportDir, policy, vaultRoot, stateDir, writer: rawWriter = fsWriter(vaultRoot), now = () => new Date(), identities = PROPOSER_IDENTITIES, isAgentActive = null, requireAuthorization = false, requireGrantProof = false, projectContext = null}) {
  validatePolicy(policy);
  // Connected path: the depositor's authorization state is mandatory, never an optional callback.
  // `isAgentActive(agent)` resolves true (active), false (revoked) or THROWS (unknown): a throw stops the run, nothing is written.
  if (requireAuthorization && typeof isAgentActive !== 'function') throw Error('Authorization status is required on the connected path');
  const writer = sealWriter(rawWriter);
  await assertPrivateDir(exportDir);
  await assertDisjoint(exportDir, vaultRoot); await assertDisjoint(stateDir, vaultRoot); await assertDisjoint(exportDir, stateDir);
  await fs.mkdir(stateDir, {recursive: true, mode: 0o700});
  const exportReal = await fs.realpath(exportDir);
  const entries = strictManifest(JSON.parse((await safeReadSourceFile(exportReal, 'export-manifest.json', 1 << 20)).text));
  const journal = new DocJournal(stateDir, {now});
  return withDocLock(stateDir, async () => {
    const result = {applied: [], duplicate: [], needs_review: [], rejected: [], conflict: [], skipped: 0};
    let events = await journal.read();
    // Crash recovery: an apply_started with no later event for that proposal.
    for (const [pid, hist] of DocJournal.byProposal(events)) {
      const last = hist.at(-1);
      if (last.type !== 'apply_started') continue;
      await writer.cleanTemp?.(last.path, {tmpName: tmpNameFor(pid)});
      const existing = await writer.read(last.path);
      // A note written just before a crash is re-judged: if its grant was revoked in that window it stays local and is never published.
      if (existing?.sha256 === last.sha256) {
        const proof = {grant_ref: last.grant_ref, consent_ref: last.consent_ref, base_commit_sha: last.base_commit_sha};
        const stillActive = !isAgentActive || await isAgentActive(last.agent, proof); // unknown status throws: the run stops, nothing is published
        await journal.append(stillActive ? 'recovered' : 'revoked_during_apply', {proposal_id: pid, agent: last.agent, project: last.project, path: last.path, sha256: last.sha256, bytes: last.bytes,
          ...(last.operation ? {operation: last.operation} : {}), ...(last.grant_ref ? proof : {})});
      }
      else await journal.append('rejected', {proposal_id: pid, reason: RETRY});
    }
    events = await journal.read();
    for (const entry of [...entries].sort((a, b) => a.seq - b.seq)) {
      const pid = entry.proposal_id;
      const hist = DocJournal.byProposal(events).get(pid) ?? [];
      const last = hist.at(-1);
      if (last && (TERMINAL.has(last.type) || (last.type === 'rejected' && last.reason !== RETRY) || last.type === 'apply_started')) { result.skipped++; continue; }
      const approval = last?.type === 'owner_approved' && last.sha256 === entry.sha256 && last.agent === entry.author_agent && last.policy_version === policy.version ? last : null;
      if (last?.type === 'needs_review' && last.sha256 === entry.sha256 && last.policy_version === policy.version) { result.skipped++; continue; }
      if (!hist.length) events.push(await journal.append('deposited', {proposal_id: pid, agent: entry.author_agent, sha256: entry.sha256, bytes: entry.bytes}));
      const verdict = await decide(entry, {approved: Boolean(approval)});
      if (verdict.type === 'accept') {
        const rel = verdict.path;
        const proof = {grant_ref: entry.grant_ref, consent_ref: entry.consent_ref, base_commit_sha: entry.base_commit_sha};
        if (requireGrantProof && !entry.grant_ref) { events.push(await journal.append('rejected', {proposal_id: pid, agent: entry.author_agent, reason: 'grant_unproven'})); result.rejected.push(pid); continue; }
        if (isAgentActive && !(await isAgentActive(entry.author_agent, proof))) { events.push(await journal.append('rejected', {proposal_id: pid, agent: entry.author_agent, reason: 'agent_revoked_at_apply'})); result.rejected.push(pid); continue; }
        const meta = {proposal_id: pid, agent: entry.author_agent, project: verdict.project, ...(verdict.operation ? {operation: verdict.operation} : {report_id: verdict.report_id}),
          path: rel, sha256: entry.sha256, bytes: entry.bytes, ...(entry.grant_ref ? proof : {})};
        events.push(await journal.append('accepted', {...meta, policy_version: policy.version, ...(approval ? {approved_by: 'owner'} : {})}));
        events.push(await journal.append('apply_started', meta));
        // Last check immediately before the write: a grant revoked after export must not produce a note or a relay line.
        if (isAgentActive && !(await isAgentActive(entry.author_agent, proof))) { events.push(await journal.append('rejected', {proposal_id: pid, agent: entry.author_agent, reason: 'agent_revoked_at_apply'})); result.rejected.push(pid); continue; }
        const made = await writer.createExclusive(rel, verdict.buffer, {tmpName: tmpNameFor(pid), provenance: {agent: entry.author_agent, proposal_id: pid, policy_version: policy.version, claim: 'agent_claim'}});
        if (made.created) {
          events.push(await journal.append('applied', meta)); result.applied.push(pid);
          // Revocation cannot cancel a write already made: a revocation landing inside this window is detected and the report is
          // withheld from every publication (it stays in the inbox for the owner), never silently published.
          if (isAgentActive && !(await isAgentActive(entry.author_agent, proof).catch(() => false))) { events.push(await journal.append('revoked_during_apply', meta)); result.revoked_during_apply = [...(result.revoked_during_apply ?? []), pid]; }
          continue;
        }
        const existing = await writer.read(rel);
        if (existing?.sha256 === entry.sha256) { events.push(await journal.append('duplicate', {proposal_id: pid, path: rel, sha256: entry.sha256})); result.duplicate.push(pid); continue; }
        // Keep the refused content before announcing the conflict; failure aborts the run and leaves apply_started for the next recovery.
        const copy = path.join(stateDir, 'conflicts', `${pid}.md`);
        await fs.mkdir(path.dirname(copy), {recursive: true, mode: 0o700});
        try { await fs.writeFile(copy, verdict.buffer, {mode: 0o600, flag: 'wx'}); }
        catch (e) { if (e.code !== 'EEXIST' || sha256(await fs.readFile(copy)) !== entry.sha256) throw e; }
        events.push(await journal.append('conflict', {proposal_id: pid, path: rel, sha256: entry.sha256, existing_sha256: existing?.sha256 ?? null, kept_copy: true, reason: 'target_exists_with_other_content'}));
        result.conflict.push(pid);
      } else {
        const extra = verdict.type === 'needs_review' ? {sha256: entry.sha256, project: verdict.project, policy_version: policy.version} : {};
        events.push(await journal.append(verdict.type, {proposal_id: pid, agent: entry.author_agent, reason: verdict.reason, ...extra}));
        result[verdict.type].push(pid);
      }
    }
    return {...result, journal_events: (await journal.read()).length};
  });

  async function decide(entry, {approved}) {
    const reject = reason => ({type: 'rejected', reason});
    const agent = entry.author_agent;
    if (!agentRe.test(agent ?? '')) return reject('invalid_author');
    if ((policy.revoked_agents ?? []).includes(agent)) return reject('agent_revoked');
    const createsProject = entry.target_path.startsWith(projectInitPrefix);
    const grant = Object.hasOwn(policy.agents, agent) ? policy.agents[agent] : null;
    const creation = policy.project_creation;
    if (createsProject ? (!requireGrantProof || !isAgentActive || !creation?.agents.includes(agent) || !projectContext) : !grant) {
      return reject(createsProject ? 'project_creation_not_allowed' : 'agent_not_allowed');
    }
    if (Object.hasOwn(identities, agent) ? (entry.oauth_client_id !== undefined && entry.oauth_client_id !== identities[agent] && !isHomeMemoryClient(agent, entry.oauth_client_id)) : entry.oauth_client_id !== undefined) return reject('client_identity_mismatch');
    if (!Object.hasOwn(identities, agent)) return reject('unknown_proposer_identity');
    let note;
    try { note = await safeReadSourceFile(exportReal, entry.exported_file, 40000); } catch { return reject('export_unreadable'); }
    if (note.sha256 !== entry.sha256 || note.bytes !== entry.bytes || (entry.git_blob_sha1 !== undefined && entry.git_blob_sha1 !== gitBlobSha1(note.raw))) return reject('export_integrity');
    try { scan(note.text); } catch { return reject('secret_detected'); }
    if (createsProject) {
      const {projectMap, capacity} = projectContext;
      let spec;
      try { spec = parseProjectInit(entry.target_path, note.text); } catch { return reject('not_a_canonical_project'); }
      const events = await journal.read();
      const revoked = new Set(events.filter(event => event.type === 'revoked_during_apply').map(event => event.proposal_id));
      const prior = events.filter(event => event.operation === 'project-init' && ['applied', 'recovered'].includes(event.type) && !revoked.has(event.proposal_id));
      const projects = [...projectMap.projects];
      const pending = prior.filter(created => !projects.some(p => p.id === created.project));
      for (const created of pending) {
        const file = await safeReadSourceFile(vaultRoot, created.path);
        if (file.sha256 !== created.sha256) throw Error('Journaled project changed before publication');
        const record = parseProjectInit(projectInitPrefix + created.project + '.md', file.text);
        projects.push({id: record.id, name: record.name, status: 'active', notes: [record.path]});
      }
      if (projects.length >= MAX_PROJECTS) return reject('project_capacity');
      if (projectExists(spec, projects)) return reject('project_already_exists');
      const prospective = [...projects, {id: spec.id, name: spec.name, status: 'active', notes: [spec.path]}];
      const referenced = new Set(prospective.flatMap(project => project.notes ?? []));
      try { validateProjectMap({...projectMap, projects: prospective}, referenced, projectMap.approved_commit); }
      catch { return reject('project_map_invalid_or_full'); }
      if (capacity.notes + pending.length >= MAX_APPROVED_NOTES ||
          capacity.bytes + pending.reduce((total, event) => total + event.bytes, 0) + note.bytes > MAX_APPROVED_BYTES) {
        return reject('project_snapshot_full');
      }
      if (prior.filter(event => event.agent === agent && day(event.ts) === day(now().toISOString())).length >= (creation.limits?.[agent] ?? creation.max_per_day)) return reject('project_creation_quota');
      return {type: 'accept', path: spec.path, project: spec.id, operation: 'project-init', buffer: note.raw};
    }
    let parsed;
    try { parsed = parseReportNote(note.text); } catch { return reject('not_a_canonical_report'); }
    const {report, agent: declared} = parsed;
    if (declared !== agent) return reject('declared_agent_mismatch');
    if (!grant.projects.includes(report.project_id)) return reject('out_of_scope_project');
    const rel = policy.projects[report.project_id].reports_dir + entry.target_path.slice(PROPOSAL_ROOT.length);
    if (!validVaultRelPath(rel) || GOVERNANCE_PATHS.has(rel)) return reject('unsafe_target');
    if (!approved) {
      if (isInjection(note.text)) return {type: 'needs_review', reason: 'untrusted_instruction', project: report.project_id};
      const today = day(now().toISOString());
      const mine = (await journal.read()).filter(e => (e.type === 'applied' || e.type === 'recovered') && e.operation !== 'project-init' && e.agent === agent && day(e.ts) === today);
      if (mine.length >= grant.max_per_day || mine.reduce((n, e) => n + e.bytes, 0) + note.bytes > grant.max_bytes_per_day) return {type: 'needs_review', reason: 'quota_exceeded', project: report.project_id};
    }
    return {type: 'accept', path: rel, project: report.project_id, buffer: note.raw, report_id: reportId(report)};
  }
}

// Owner decision on a waiting proposal, bound to what was reviewed (content hash,
// agent, project, policy version). A later content or policy change voids it.
export async function recordOwnerDecision({stateDir, proposalId, approve, now = () => new Date()}) {
  if (!uuidRe.test(proposalId)) throw Error('Invalid proposal id');
  const journal = new DocJournal(stateDir, {now});
  return withDocLock(stateDir, async () => {
    const waiting = (DocJournal.byProposal(await journal.read()).get(proposalId) ?? []).at(-1);
    if (waiting?.type !== 'needs_review') throw Error('Proposal is not waiting for review');
    return journal.append(approve ? 'owner_approved' : 'owner_rejected', {proposal_id: proposalId, sha256: waiting.sha256, agent: waiting.agent, project: waiting.project,
      policy_version: waiting.policy_version, reviewed_reason: waiting.reason, by: 'owner'});
  });
}
