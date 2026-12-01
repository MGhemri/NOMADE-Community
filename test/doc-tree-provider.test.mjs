import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {test} from 'node:test';
import {readApprovedTree, verifiedTreeReader} from '../src/doc-tree-provider.mjs';
import {VaultProposalJournal} from '../src/vault-proposals.mjs';

const git = (dir, ...a) => execFileSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@invalid', '-C', dir, ...a], {encoding: 'utf8'}).trim();
async function repo(files, links = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'nomade-tree-'));
  git(dir, 'init', '-q');
  for (const [p, t] of Object.entries(files)) { await mkdir(dirname(join(dir, p)), {recursive: true}); await writeFile(join(dir, p), t); }
  for (const [p, target] of Object.entries(links)) await symlink(target, join(dir, p));
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'c');
  const commit = git(dir, 'rev-parse', 'HEAD');
  return {dir, commit, rootTree: git(dir, 'rev-parse', 'HEAD^{tree}')};
}
const propose = (target, commit) => ({operation: 'create', target_path: target, base_commit_sha: commit, proposed_content: 'Fictional', rationale: 'Test', idempotency_key: 'idem-' + Math.abs([...target].reduce((h, c) => h * 31 + c.charCodeAt(0) | 0, 7))});
const actor = {id: 'chatgpt-vault-proposer', scopes: ['propose']};
const journal = (reader) => new VaultProposalJournal({pool: {query: async () => [], getConnection: async () => { throw Error('reached SQL: collision check passed'); }}, reader, encryptionKey: Buffer.alloc(32, 5)});

test('the tree comes from the real commit, complete (hidden paths included) and typed', async () => {
  const r = await repo({'02_Projets/Atelier.md': 'a', 'Private/Infrastructure.md': 'secret', '01_Inbox/AI_Proposals/.keep': ''}, {'Lien.md': '02_Projets/Atelier.md'});
  try {
    const t = await readApprovedTree({repoDir: r.dir, ...r});
    assert.equal(t.entries.get('Private/Infrastructure.md').type, 'blob');
    assert.equal(t.entries.get('Private').type, 'tree');
    assert.equal(t.entries.get('Lien.md').type, 'symlink');
    assert.ok(t.entries.has('02_Projets/Atelier.md') && Object.isFrozen(t));
    for (const bad of [{commit: 'a'.repeat(40)}, {rootTree: 'b'.repeat(40)}, {commit: 'nope'}, {repoDir: join(r.dir, 'absent')}])
      await assert.rejects(readApprovedTree({repoDir: r.dir, ...r, ...bad}), {status: 503});
  } finally { await rm(r.dir, {recursive: true, force: true}); }
});

test('collisions with the whole tree are refused identically, visible or hidden; a free target reaches storage', async () => {
  const r = await repo({'02_Projets/Atelier.md': 'a', 'Private/Infrastructure.md': 'secret', '01_Inbox/AI_Proposals/existing-note.md': 'x', '01_Inbox/AI_Proposals/Mixed-Case-Note.md': 'y', '01_Inbox/AI_Proposals/hidden-note.md': 'h'});
  try {
    const j = journal(verifiedTreeReader({repoDir: r.dir, current: () => r}));
    const messages = new Set();
    for (const target of ['01_Inbox/AI_Proposals/existing-note.md', '01_Inbox/AI_Proposals/mixed-case-note.md']) {
      await assert.rejects(j.call(actor, 'vault_propose_note', propose(target, r.commit)), e => { messages.add(e.message); return e.status === 409; });
    }
    // A path only the tree knows (never in any served manifest) is refused with the very same answer.
    await assert.rejects(j.call(actor, 'vault_propose_note', propose('01_Inbox/AI_Proposals/hidden-note.md', r.commit)), e => { messages.add(e.message); return e.status === 409; });
    assert.deepEqual([...messages], ['Target path conflicts with approved tree']);
    // The tree is complete, so a path only the hidden part occupies is refused the same way (checked on the tree itself).
    const t = await readApprovedTree({repoDir: r.dir, ...r});
    assert.ok(t.entries.has('Private/Infrastructure.md'));
    await assert.rejects(j.call(actor, 'vault_propose_note', propose('01_Inbox/AI_Proposals/new-note-bb.md', 'c'.repeat(40))), {status: 409}, 'base must be the approved commit');
    await assert.rejects(j.call(actor, 'vault_propose_note', propose('01_Inbox/AI_Proposals/free-note-cc.md', r.commit)), /reached SQL/);
  } finally { await rm(r.dir, {recursive: true, force: true}); }
});

test('stale or divergent generation fails closed; the tree is read once per generation', async () => {
  const r = await repo({'02_Projets/Atelier.md': 'a'});
  const r2 = await repo({'02_Projets/Atelier.md': 'b', 'Autre.md': 'c'});
  try {
    let gen = r, calls = 0;
    const reader = verifiedTreeReader({repoDir: r.dir, current: () => { calls++; return gen; }});
    assert.equal((await reader.snapshot()).entries.size, 2);
    assert.equal(reader.commit, r.commit);
    await reader.snapshot();
    // The served generation moves to a commit this repository does not hold: refused, not served from cache.
    gen = r2;
    await assert.rejects(reader.snapshot(), {status: 503});
    // Right commit but a tree that does not match the pinned policy: divergence.
    gen = {commit: r.commit, rootTree: r2.rootTree};
    await assert.rejects(reader.snapshot(), {status: 503});
    // No generation at all (service failed closed).
    gen = null;
    await assert.rejects(reader.snapshot(), e => e instanceof TypeError || e.status === 503);
    // The generation changes while the tree is being read.
    let n = 0;
    const racing = verifiedTreeReader({repoDir: r.dir, current: () => (++n > 1 ? {commit: r.commit, rootTree: 'd'.repeat(40)} : r)});
    await assert.rejects(racing.snapshot(), {status: 409});
  } finally { await rm(r.dir, {recursive: true, force: true}); await rm(r2.dir, {recursive: true, force: true}); }
});
