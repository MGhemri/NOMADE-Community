// Conformance suite for the applicator writer contract (src/doc-writer-contract.mjs).
// Run it against any adapter (filesystem fixture today, local Obsidian MCP adapter
// on a FICTIONAL vault later): `runWriterConformance({name, make})` where make()
// returns {writer, root, cleanup, peek(rel)->Buffer|null, plantTemp(rel,name)}.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';

const sha = b => createHash('sha256').update(b).digest('hex');
const opts = (n = 'a') => ({tmpName: `.doc-${n}.tmp`, provenance: {agent: 'chatgpt-vault-proposer', proposal_id: '00000000-0000-4000-8000-000000000001', policy_version: 'p1', claim: 'agent_claim'}});

export function runWriterConformance({name, make, cleanTemp = 'removes-named'}) {
  const withWriter = async fn => { const ctx = await make(); try { await fn(ctx); } finally { await ctx.cleanup(); } };
  test(`${name}: creates once, never overwrites, reports the existing hash`, () => withWriter(async ({writer, peek}) => {
    const rel = '01_Inbox/AI_Reports/p/note-00000001.md', first = Buffer.from('premier contenu\n'), second = Buffer.from('autre contenu\n');
    assert.equal(await writer.read(rel), null);
    assert.deepEqual(await writer.createExclusive(rel, first, opts()), {created: true});
    assert.deepEqual(await writer.createExclusive(rel, second, opts('b')), {created: false});
    assert.equal((await writer.read(rel)).sha256, sha(first));
    assert.deepEqual(await peek(rel), first);
  }));
  test(`${name}: exactly one of many concurrent creations wins`, () => withWriter(async ({writer, peek}) => {
    const rel = '01_Inbox/AI_Reports/p/race-00000001.md';
    const results = await Promise.all(Array.from({length: 8}, (_, i) => writer.createExclusive(rel, Buffer.from(`contenu ${i}\n`), opts(String(i)))));
    assert.equal(results.filter(r => r.created).length, 1);
    assert.ok((await peek(rel)).toString().startsWith('contenu '));
  }));
  test(`${name}: refuses traversal and absolute targets, writes nothing outside`, () => withWriter(async ({writer}) => {
    for (const rel of ['../escape.md', '01_Inbox/../../escape.md', '/abs/escape.md', 'a\\b.md', '01_Inbox/AI_Reports/p/../../../x.md'])
      await assert.rejects(writer.createExclusive(rel, Buffer.from('x'), opts()), undefined, rel);
  }));
  test(`${name}: cleanTemp removes only the named temporary`, () => withWriter(async ({writer, plantTemp, tempExists}) => {
    const rel = '01_Inbox/AI_Reports/p/tmp-00000001.md';
    await plantTemp(rel, '.doc-mine.tmp'); await plantTemp(rel, '.doc-theirs.tmp');
    await writer.cleanTemp(rel, {tmpName: '.doc-mine.tmp'});
    // 'removes-named': the writer owns the temporaries it names. 'never-removes': the writer is an adapter whose
    // server owns its own temporaries, so nothing may be deleted on its behalf.
    assert.equal(await tempExists(rel, '.doc-mine.tmp'), cleanTemp === 'never-removes');
    assert.equal(await tempExists(rel, '.doc-theirs.tmp'), true);
  }));
  test(`${name}: the contract exposes no other operation`, () => withWriter(async ({writer}) => {
    for (const forbidden of ['write', 'patch', 'append', 'restore', 'handoff', 'record_handoff', 'delete', 'rename']) assert.equal(typeof writer[forbidden], 'undefined');
  }));
}
