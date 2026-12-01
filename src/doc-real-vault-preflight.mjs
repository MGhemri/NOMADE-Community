// READ-ONLY readiness check before the owner ever considers moving the documentary loop from the fictional vault to the real one.
// It writes nothing, activates nothing and never lifts the existing guard: the runner still refuses any vault that is not marked as a
// fictional fixture (NOT_FIXTURE). Turning a real vault on stays a separate, explicit owner decision outside this change.
import {execFile} from 'node:child_process';
import {readFile, readdir, stat} from 'node:fs/promises';
import {isAbsolute, join, relative} from 'node:path';
import {promisify} from 'node:util';
import {PROPOSER_IDENTITIES, validatePolicy} from './doc-applier.mjs';

const run = promisify(execFile);
const git = (cwd, ...a) => run('git', ['-c', 'safe.directory=*', '-C', cwd, ...a], {env: {PATH: process.env.PATH, GIT_TERMINAL_PROMPT: '0'}}).then(r => r.stdout.trim());
const inside = (a, b) => { const r = relative(a, b); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); };

export async function realVaultPreflight(c, {uid = process.getuid?.()} = {}) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({name, ok: Boolean(ok), ...(detail ? {detail: String(detail).slice(0, 200)} : {})});
  const guard = async (name, fn) => { try { const r = await fn(); add(name, r === true || r?.ok === true, r?.detail); } catch (e) { add(name, false, e.message); } };
  const abs = ['vault', 'export_dir', 'state_dir', 'runner_dir', 'releases_dir'].every(k => typeof c[k] === 'string' && isAbsolute(c[k]));
  add('absolute paths', abs);
  if (!abs) return {ready: false, guard: 'NOT_FIXTURE guard untouched', checks};
  let policy;
  await guard('policy valid and bounded', async () => {
    policy = JSON.parse(await readFile(c.policy, 'utf8')); validatePolicy(policy);
    const agents = Object.entries(policy.agents);
    if (!agents.length || agents.some(([a, v]) => !Object.hasOwn(PROPOSER_IDENTITIES, a) || !(v.max_per_day >= 1 && v.max_per_day <= 200) || !(v.max_bytes_per_day >= 1))) return {ok: false, detail: 'every agent needs a known identity and a bounded quota'};
    if (Object.values(policy.projects).some(p => !p.reports_dir.startsWith('01_Inbox/AI_Reports/'))) return {ok: false, detail: 'reports must stay under 01_Inbox/AI_Reports/'};
    return true;
  });
  await guard('vault is a Git repository with a clean index and tree', async () => {
    await git(c.vault, 'rev-parse', '--verify', 'HEAD');
    const status = await git(c.vault, 'status', '--porcelain');
    return status === '' ? true : {ok: false, detail: 'uncommitted changes in the vault: the loop would commit around them'};
  });
  await guard('rollback point exists (owner-created Git ref)', async () => { await git(c.vault, 'rev-parse', '--verify', `${c.backup_ref}^{commit}`); return true; });
  await guard('export/state/runner dirs private and disjoint from the vault', async () => {
    for (const d of [c.export_dir, c.state_dir, c.runner_dir]) {
      const s = await stat(d);
      if ((s.mode & 0o077) !== 0 || inside(c.vault, d) || inside(d, c.vault)) return {ok: false, detail: d};
    }
    return true;
  });
  await guard('writer is the pinned local Obsidian MCP (no fs fallback)', () => c.writer === 'obsidian-mcp');
  await guard('authorization comes from the OAuth grants (no manual registry)', () => Boolean(c.authorization?.grants) && c.registry === undefined);
  await guard('Home gets a tree-only mirror, never the vault', async () => {
    if (!c.reference_repo || !Number.isSafeInteger(c.service_gid)) return {ok: false, detail: 'reference_repo and service_gid required'};
    const objs = await git(c.reference_repo, 'cat-file', '--batch-all-objects', '--batch-check');
    return objs.split('\n').filter(l => l.split(' ')[1] === 'blob').length === 0;
  });
  await guard('runner does not run as the Home service account', () => uid !== undefined && uid !== c.service_uid);
  await guard('journal directory exists and is private', async () => { const s = await stat(c.state_dir); return (s.mode & 0o077) === 0; });
  const fixture = await stat(join(c.vault, '.nomade-fixture')).then(() => true, () => false);
  add('vault kind reported (informational)', true, fixture ? 'fictional fixture' : 'REAL vault: the runner will refuse it (NOT_FIXTURE) until the owner explicitly decides otherwise');
  return {ready: checks.every(x => x.ok), real: !fixture, guard: 'NOT_FIXTURE guard untouched: this report authorizes nothing', checks};
}
