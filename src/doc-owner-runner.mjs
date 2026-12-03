// Owner runner for the Raspberry Pi: one idempotent, fail-closed cycle of the documentary chain,
// with no operator and no other machine involved:
//   export (injected: MariaDB drafts -> private export dir)
//   -> apply (create-only, authorization mandatory)
//   -> commit the applied reports in the private reference repository (real Git commit)
//   -> publish a pinned snapshot candidate bound to that commit
//   -> reload request (owner activation + order for Home; Home applies it only if its refresh is enabled)
//
// Vault: a fictional fixture (`.nomade-fixture`) or the vault named by the owner's protected
// vault authorization (src/vault-authorization.mjs); nothing else. Every step failure stops the cycle (journaled, sanitized); the next cycle starts
// again from the beginning and every step is idempotent (processed proposals are skipped, the commit
// is made only when the tree changed, nothing is published when no source changed).
import {createHash, randomBytes} from 'node:crypto';
import {execFile} from 'node:child_process';
import {chmod, chown, lstat, mkdir, readdir, readFile, rename, stat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {applyDocumentProposals} from './doc-applier.mjs';
import {DocJournal} from './doc-journal.mjs';
import {withDocLock} from './doc-lock.mjs';
import {assertVaultAllowed} from './vault-authorization.mjs';
import {buildSnapshotCandidate, gitReference} from './doc-publish.mjs';
import {assessSuccessor, readPerimeter} from './home-durable-consent.mjs';
import {isAncestor} from './doc-tree-provider.mjs';
import {openHomeLocalVaultSnapshot} from './home-local-vault.mjs';
import {projectInitPath} from './project-init.mjs';

const run = promisify(execFile);
const GIT_ID = ['-c', 'user.name=NOMADE owner runner', '-c', 'user.email=owner-runner@nomade.invalid', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false'];
const git = async (repo, ...args) => (await run('git', [...GIT_ID, '-C', repo, ...args], {encoding: 'utf8', env: {PATH: process.env.PATH, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1'}})).stdout.trim();
const PATHSPEC = ['01_Inbox/AI_Reports', '00_Index/Journal_Relais_IA.md', '00_Index/Audit_Modifications_IA.jsonl'];
const brief = e => String(e?.message ?? e).replace(/[\r\n]+/g, ' ').slice(0, 200);

async function readJson(file) { try { return JSON.parse(await readFile(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
async function writeAtomic(file, data, mode = 0o600, gid = null) {
  const tmp = file + '.' + randomBytes(6).toString('hex') + '.tmp';
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', {mode});
  if (gid !== null) {
    await chown(tmp, (await lstat(tmp)).uid, gid);
    await chmod(tmp, mode);
  }
  await rename(tmp, file);
}
// A candidate is built private to the runner (0700/0600). Home reads it as its own service account, which only
// receives READ access through the group: directories 0750, files 0640, owner unchanged (root-owned snapshot).
async function shareWithGroup(dir, gid) {
  const info = await lstat(dir);
  if (info.isSymbolicLink()) throw Error('Unexpected symbolic link in a candidate');
  await chown(dir, info.uid, gid);
  if (info.isDirectory()) { await chmod(dir, 0o750); for (const name of await readdir(dir)) await shareWithGroup(join(dir, name), gid); }
  else await chmod(dir, 0o640);
}

export async function prepareTreeMirror({vaultRoot, referenceRepo, serviceGid}) {
  if (!(await stat(join(referenceRepo, 'HEAD')).then(() => true, () => false))) {
    await mkdir(referenceRepo, {recursive: true, mode: 0o750});
    await git(referenceRepo, 'init', '-q', '--bare');
  }
  await git(vaultRoot, 'config', 'uploadpack.allowFilter', 'true');
  await git(referenceRepo, 'fetch', '-q', '--no-tags', '--filter=blob:none', pathToFileURL(vaultRoot).href, '+HEAD:refs/heads/documentary');
  // No promisor link back to the vault. The service can never lazily obtain a blob.
  const keys = await git(referenceRepo, 'config', '--get-regexp', '^remote\\..*\\.(promisor|partialclonefilter)$').catch(() => '');
  for (const line of keys.split('\n').filter(Boolean)) await git(referenceRepo, 'config', '--unset-all', line.split(' ')[0]);
  if ((await git(referenceRepo, 'cat-file', '--batch-all-objects', '--batch-check')).split('\n').some(line => line.split(' ')[1] === 'blob')) {
    throw Error('Documentary reference must not contain vault blobs');
  }
  if (Number.isSafeInteger(serviceGid)) await shareWithGroup(referenceRepo, serviceGid);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
// Statuses (never "success" before the runtime proves it serves the generation):
//   no_change  nothing new, nothing pending
//   prepared   candidate published, no reload configured (Home keeps serving what it serves)
//   ordered    an owner order was issued but the runtime has NOT proved the served generation: the next cycle resumes
//   active     the runtime reports the new activation as the one it serves
//   held       the candidate is OUTSIDE the perimeter the owner approved (durable consent): published locally, never ordered; the owner decides
export async function runOwnerCycle({dirs, policy, exportStep, makeWriter, authorization, base, reload, confirm, conform, policyForProjects = null, vaultAuthorization = null, now = () => new Date()}) {
  const {vaultRoot, stateDir, releasesDir, runnerDir} = dirs;
  // Fictional fixture, or the vault the owner nominatively authorized: nothing else (AUD-03).
  await assertVaultAllowed({vaultRoot, authorization: vaultAuthorization});
  if (typeof authorization?.isAgentActive !== 'function' || typeof exportStep !== 'function' || (reload !== undefined && typeof reload !== 'function')
      || (conform !== undefined && typeof conform !== 'function') || (confirm !== undefined && (typeof confirm?.served !== 'function' || (confirm.resend !== undefined && typeof confirm.resend !== 'function')))) throw Error('Export step and authorization status are required; reload and confirm are optional');
  await mkdir(runnerDir, {recursive: true, mode: 0o700});
  return withDocLock(runnerDir, async () => {
    const events = new DocJournal(runnerDir, {now});
    await events.append('cycle_started', {});
    let step = 'start';
    const stateFile = join(runnerDir, 'runner-state.json');
    const persist = st => writeAtomic(stateFile, st);
    const waitServed = async activation => {
      const deadline = Date.now() + (confirm?.timeoutMs ?? 0), every = confirm?.intervalMs ?? 250;
      for (;;) {
        if (await confirm.served() === activation) return true;
        if (Date.now() >= deadline) return false;
        await sleep(every);
      }
    };
    try {
      let state = (await readJson(stateFile)) ?? {base, sources: null, last: null, pending: null};
      // Settle an earlier order first: a crash after commit, publication or order resumes here, never restarts from scratch.
      if (state.pending) {
        step = 'resume';
        let p = state.pending;
        if (!reload || !confirm) return {status: 'ordered', commit: p.commit, activation: p.activation, applied: 0};
        if (p.held) { // re-judged every cycle: it proceeds only if the approved perimeter now covers it, never by itself
          const again = conform ? await conform({candidateDir: p.candidate, commit: p.commit}) : {conforming: false, reasons: p.held};
          if (!again.conforming) return {status: 'held', commit: p.commit, reasons: again.reasons, applied: 0};
          p = {...p, held: undefined}; state = {...state, pending: p}; await persist(state);
        }
        if (!p.activation) { // published, but the order was never recorded
          const requested = await reload({candidateDir: p.candidate, pin: p.pin, previous: state.last});
          p = {...p, activation: requested.activation}; state = {...state, pending: p}; await persist(state);
        }
        if (!(await waitServed(p.activation)) && confirm.resend) { await confirm.resend({candidateDir: p.candidate, pin: p.pin, activation: p.activation}); await waitServed(p.activation); }
        if (await confirm.served() !== p.activation) { await events.append('cycle_completed', {commit: p.commit, pending: true}); return {status: 'ordered', commit: p.commit, activation: p.activation, applied: 0}; }
        state = {...state, last: {commit: p.commit, activation: p.activation}, pending: null}; await persist(state);
        await events.append('activated', {commit: p.commit, activation: p.activation});
      }

      step = 'export'; await exportStep();
      const projectContext = policy.project_creation || policyForProjects ? await openHomeLocalVaultSnapshot(state.base.dir, {pin: state.base.pin}) : null;
      const cyclePolicy = policyForProjects ? await policyForProjects(policy, projectContext.projectMap) : policy;
      step = 'apply';
      const applied = await applyDocumentProposals({exportDir: dirs.exportDir, policy: cyclePolicy, vaultRoot, stateDir, writer: await makeWriter?.(vaultRoot), isAgentActive: authorization.isAgentActive,
        requireAuthorization: true, requireGrantProof: authorization.requiresGrantProof === true, projectContext, now});
      // Sources = every report the apply journal considers published material (applied/recovered, not raced).
      step = 'sources';
      const journal = (await new DocJournal(stateDir, {now}).read());
      const racedEvents = journal.filter(e => e.type === 'revoked_during_apply');
      const raced = new Set(racedEvents.map(e => e.proposal_id));
      const ids = [...new Set(journal.filter(e => (e.type === 'applied' || e.type === 'recovered') && !raced.has(e.proposal_id)).map(e => e.proposal_id))].sort();
      const sources = createHash('sha256').update(ids.join('\n')).digest('hex');
      if (state.sources === sources || (state.sources === null && ids.length === 0)) {
        await events.append('cycle_completed', {skipped: 'no_change', applied: applied.applied.length});
        return {status: 'no_change', applied: applied.applied.length};
      }

      step = 'commit';
      // Never `git init` implicitly: only a dedicated fixture may ask for it. Never sweep up what the owner already staged.
      const hasRepo = await git(vaultRoot, 'rev-parse', '--git-dir').then(() => true, () => false);
      if (!hasRepo) { if (dirs.initGit !== true) throw Object.assign(Error('The vault is not a Git repository (initGit is reserved to a dedicated fixture)'), {code: 'NO_GIT_REPO'}); await git(vaultRoot, 'init', '-q'); }
      const hasHead = await git(vaultRoot, 'rev-parse', '--verify', 'HEAD').then(() => true, () => false);
      if (hasHead && (await git(vaultRoot, 'diff', '--cached', '--name-only')).length) throw Object.assign(Error('The Git index already holds staged changes: refusing to commit them'), {code: 'INDEX_DIRTY'});
      const pathspec = []; for (const p of PATHSPEC) if (await stat(join(vaultRoot, p)).then(() => true, () => false)) pathspec.push(p);
      for (const p of new Set(journal.filter(e => ids.includes(e.proposal_id) && ['applied', 'recovered'].includes(e.type) &&
        e.operation === 'project-init' && e.path === projectInitPath(e.project)).map(e => e.path))) pathspec.push(p);
      // A report written in a revocation race stays local: it is never committed nor published.
      const excluded = [...new Set(racedEvents.map(e => e.path).filter(Boolean))].map(p => `:(exclude)${p}`);
      const spec = [...pathspec, ...excluded];
      if (pathspec.length) await git(vaultRoot, 'add', '--', ...spec);
      const dirty = pathspec.length > 0 && (await git(vaultRoot, 'diff', '--cached', '--name-only', '--', ...spec)).length > 0;
      if (dirty || !hasHead) await git(vaultRoot, 'commit', '-q', '--allow-empty', '-m', `NOMADE: reports ${ids.length} sources ${sources.slice(0, 12)}`, ...(hasHead && pathspec.length ? ['--only', '--', ...spec] : []));
      const commit = await git(vaultRoot, 'rev-parse', 'HEAD');

      // Home's service account must never read the vault: it only gets a tree-only mirror (no blob content) of the documentary commit.
      if (dirs.referenceRepo) await prepareTreeMirror({vaultRoot, referenceRepo: dirs.referenceRepo, serviceGid: dirs.serviceGid});
      step = 'publish';
      const out = join(releasesDir, commit);
      const built = await buildSnapshotCandidate({baseDir: state.base.dir, basePin: state.base.pin, vaultRoot, stateDir, outDir: out, policy: cyclePolicy, reference: gitReference({repoDir: vaultRoot, commit}), now});
      if (Number.isSafeInteger(dirs.serviceGid)) await shareWithGroup(out, dirs.serviceGid);
      await events.append('published', {commit, sources, notes: built.notes});

      step = 'reload';
      // Without a reload step the candidate is only prepared: Home keeps serving what it serves (the safe default).
      if (!reload) {
        await persist({base: {dir: out, pin: built.pin}, sources, last: {commit, activation: null}, pending: null});
        await events.append('cycle_completed', {commit, sources, activation: null});
        return {status: 'prepared', commit, applied: applied.applied.length, activation: null, pin: built.pin};
      }
      // Intent first: after a crash the next cycle knows a candidate waits for its order.
      let pending = {commit, candidate: out, pin: built.pin, activation: null, at: now().toISOString()};
      if (conform) {
        const verdict = await conform({candidateDir: out, commit});
        if (!verdict.conforming) {
          state = {base: {dir: out, pin: built.pin}, sources, last: state.last, pending: {...pending, held: verdict.reasons}}; await persist(state);
          await events.append('cycle_completed', {commit, sources, status: 'held', reasons: verdict.reasons});
          return {status: 'held', commit, reasons: verdict.reasons, applied: applied.applied.length, pin: built.pin};
        }
      }
      state = {base: {dir: out, pin: built.pin}, sources, last: state.last, pending}; await persist(state);
      const requested = await reload({candidateDir: out, pin: built.pin, previous: state.last});
      pending = {...pending, activation: requested.activation}; state = {...state, pending}; await persist(state);
      await events.append('activating', {commit, activation: requested.activation});
      step = 'confirm';
      const active = Boolean(confirm) && (await waitServed(requested.activation));
      if (active) { state = {...state, last: {commit, activation: requested.activation}, pending: null}; await persist(state); await events.append('activated', {commit, activation: requested.activation}); }
      await events.append('cycle_completed', {commit, sources, activation: requested.activation, status: active ? 'active' : 'ordered'});
      return {status: active ? 'active' : 'ordered', commit, applied: applied.applied.length, activation: requested.activation, pin: built.pin};
    } catch (e) {
      await events.append('cycle_failed', {step, code: String(e?.code ?? 'ERROR').slice(0, 40), reason: brief(e)}).catch(() => {});
      throw Object.assign(e instanceof Error ? e : Error(String(e)), {cycleStep: step});
    }
  });
}

// Default reload for Home: the OWNER writes the new protected activation (6 exact keys) and a bounded order.
// Home applies it only if its refresh is enabled and the previous generation matches; consent is never carried over.
// WARNING: with Home refresh disabled, changing the protected profile makes Home stop serving (by design): use `reload` only where refresh is enabled.
export async function writeHomeActivation({profileFile, orderFile, candidateDir, pin, servedActivation, gid = null, now = () => new Date(), signal = null}) {
  const old = await readJson(profileFile);
  // `from` is what the runtime SERVES (its own durable state), not what the file says: a profile written but never adopted is not "served".
  const from = servedActivation ? await servedActivation() : old?.activation ?? null;
  // Idempotent resume: the protected profile already holds this very candidate.
  const reuse = old && old.root === candidateDir && old.commit === pin.commit ? old.activation : null;
  const activation = reuse ?? randomBytes(16).toString('hex');
  if (from && from === activation) return {activation, ordered: false};
  if (!reuse) await writeAtomic(profileFile, {root: candidateDir, commit: pin.commit, activation, manifestSha256: pin.manifestSha256, projectMapSha256: pin.projectMapSha256, policySha256: pin.policySha256}, 0o640, gid);
  if (from) {
    const issued = now();
    await writeAtomic(orderFile, {schema_version: 1, action: 'refresh', from_activation: from, to_activation: activation, nonce: randomBytes(18).toString('base64url'), issued_at: issued.toISOString(), expires_at: new Date(issued.getTime() + 600000).toISOString()}, 0o640, gid);
    if (signal) await signal();
  }
  return {activation, ordered: Boolean(from)};
}

// What Home reports as served, from its own durable refresh state (private file the service writes after the swap). No new transport.
export async function homeServedActivation(stateFile) {
  const st = await readJson(stateFile).catch(() => null);
  return /^[a-f0-9]{32}$/.test(st?.current?.activation ?? '') && !st.pending ? st.current.activation : null;
}
export const homeConsentNow = stateFile => async () => {
  const st = await readJson(stateFile).catch(() => null);
  return /^[a-f0-9]{64}$/.test(st?.current?.consent ?? '') ? st.current.consent : null;
};

// Durable-consent helpers derived from Home's own durable state (the approved perimeter recorded when the owner anchored it).
// `conform` judges a candidate against that perimeter; `acceptBase` accepts a draft base only if it lies on the approved lineage
// (anchor <= base <= head of the reference repository). Returns null when Home runs in the strict per-generation mode.
export async function durableFromState({stateFile, repoDir}) {
  const st = await readJson(stateFile).catch(() => null);
  const d = st?.durable;
  if (!d) return null;
  const reportsDirs = d.reports_dirs;
  const conform = async ({candidateDir, commit}) => {
    try {
      const candidate = await readPerimeter(candidateDir, reportsDirs);
      const descendant = commit === d.anchor || await isAncestor({repoDir, ancestor: d.anchor, commit});
      return assessSuccessor({anchor: d.perimeter, candidate, reportsDirs, descendant});
    } catch { return {conforming: false, reasons: ['unverifiable']}; }
  };
  const acceptBase = async base => {
    const head = await git(repoDir, 'rev-parse', 'HEAD');
    return (base === d.anchor || await isAncestor({repoDir, ancestor: d.anchor, commit: base})) && (base === head || await isAncestor({repoDir, ancestor: base, commit: head}));
  };
  return {conform, acceptBase};
}

// Operational proof for the consent page (AUD-14): after every completed cycle the runner
// records when it last completed and with which status. Atomic replace, never partial.
export async function writeRunnerHeartbeat({file, status, gid = null, now = () => new Date()}) {
  const {writeFile, rename, chown} = await import('node:fs/promises');
  const tmp = file + '.tmp-' + process.pid;
  await writeFile(tmp, JSON.stringify({at: now().toISOString(), status}) + '\n', {mode: 0o640});
  if (Number.isSafeInteger(gid)) {
    await chown(tmp, process.getuid?.() ?? 0, gid);
    await chmod(tmp, 0o640);
  }
  await rename(tmp, file);
}
