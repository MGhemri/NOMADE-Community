// Complete, verified path/type tree of the approved documentary commit, for proposal collision checks.
//
// `vault_propose_note` must refuse a target that collides (case, file/dir) with ANYTHING in the
// approved tree, including notes the Home projection does not serve. The Home reader only knows
// the visible manifest, which is NOT the Git tree, so the tree comes from the real commit in a
// LOCAL private reference repository: no network, no fetch per call. A commit tree is immutable,
// so it is read once per generation and cached; staleness is decided by comparing generations.
//
// The result is for the proposal journal only. It is never handed to a reader tool, and a refusal
// is the same generic 409 whether the colliding path is visible or hidden (no catalogue leak).
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {problem} from './operation-journal.mjs';

const run = promisify(execFile);
const COMMIT = /^[a-f0-9]{40}$/;
const MAX_ENTRIES = 200000;

async function git(repoDir, args, maxBuffer = 64 * 1024 * 1024) {
  try { return (await run('git', ['-c', 'safe.directory=' + repoDir, '-C', repoDir, ...args], {maxBuffer, encoding: 'utf8', env: {PATH: process.env.PATH, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1'}})).stdout; }
  catch { throw problem(503, 'Approved documentary tree unavailable'); }
}

// True only if `ancestor` is an ancestor of (or equal to) `commit` in the local reference repository. Any doubt is false.
export async function isAncestor({repoDir, ancestor, commit}) {
  if (typeof repoDir !== 'string' || !COMMIT.test(ancestor ?? '') || !COMMIT.test(commit ?? '')) return false;
  try { await run('git', ['-c', 'safe.directory=' + repoDir, '-C', repoDir, 'merge-base', '--is-ancestor', ancestor, commit], {env: {PATH: process.env.PATH, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1'}}); return true; }
  catch { return false; }
}

export async function readApprovedTree({repoDir, commit, rootTree}) {
  if (typeof repoDir !== 'string' || !COMMIT.test(commit) || !COMMIT.test(rootTree)) throw problem(503, 'Approved documentary tree unavailable');
  // Both ends must agree: the commit really exists locally AND its tree is the one the pinned policy names.
  if ((await git(repoDir, ['rev-parse', '--verify', `${commit}^{commit}`])).trim() !== commit) throw problem(503, 'Approved documentary tree diverges');
  if ((await git(repoDir, ['rev-parse', '--verify', `${commit}^{tree}`])).trim() !== rootTree) throw problem(503, 'Approved documentary tree diverges');
  const raw = await git(repoDir, ['ls-tree', '-r', '-t', '-z', '--full-tree', commit]);
  const entries = new Map();
  for (const record of raw.split('\0')) {
    if (!record) continue;
    const m = record.match(/^(\d{6}) (blob|tree|commit) [a-f0-9]{40}\t([\s\S]+)$/);
    if (!m) throw problem(503, 'Approved documentary tree unreadable');
    // A symlink or submodule is never a directory the proposal may live under.
    const type = m[2] === 'tree' ? 'tree' : m[1] === '120000' ? 'symlink' : m[2] === 'commit' ? 'submodule' : 'blob';
    entries.set(m[3], {type});
    if (entries.size > MAX_ENTRIES) throw problem(503, 'Approved documentary tree too large');
  }
  if (!entries.size) throw problem(503, 'Approved documentary tree is empty');
  return Object.freeze({commit, rootTree, entries});
}

// Reader facade for VaultProposalJournal: `commit` and `snapshot()` only, re-verified against the
// generation currently served. `current()` returns {commit, rootTree} of that generation (Home service).
export function verifiedTreeReader({repoDir, current}) {
  let cached = null;
  return {
    get commit() { const gen = current(); if (!gen) throw problem(503, 'Approved documentary tree unavailable'); return gen.commit; },
    async snapshot() {
      const gen = current();
      if (!gen || !COMMIT.test(gen.commit) || !COMMIT.test(gen.rootTree)) throw problem(503, 'Approved documentary tree unavailable');
      if (!cached || cached.commit !== gen.commit || cached.rootTree !== gen.rootTree) cached = await readApprovedTree({repoDir, commit: gen.commit, rootTree: gen.rootTree});
      // The generation may have moved while the tree was being read: never return a stale tree.
      const after = current();
      if (!after || after.commit !== cached.commit || after.rootTree !== cached.rootTree) throw problem(409, 'Approved base changed');
      return {rootTree: cached.rootTree, entries: cached.entries};
    }
  };
}
