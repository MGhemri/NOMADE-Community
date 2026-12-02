// PR-06c-2 — deposit receipts (EX-33): derived from the runner journal at publication, carried by
// the pinned generation policy, shown to the AUTHOR only. Fictional data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {MAX_RECEIPTS, receiptsFromJournal, validateNrpPolicy} from '../src/home-nrp-policy.mjs';
import {withReceipt} from '../src/home-propose-gateway.mjs';

const pid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const A = 'nomade-chatgpt-proposer', B = 'nomade-claude-proposer';

test('receipt states follow the last decisive journal event; published only when carried by the generation', () => {
  const events = [
    {seq: 1, type: 'deposited', proposal_id: pid(1), agent: A}, {seq: 2, type: 'accepted', proposal_id: pid(1), agent: A}, {seq: 3, type: 'applied', proposal_id: pid(1), agent: A},
    {seq: 4, type: 'deposited', proposal_id: pid(2), agent: A}, {seq: 5, type: 'accepted', proposal_id: pid(2), agent: A}, {seq: 6, type: 'applied', proposal_id: pid(2), agent: A},
    {seq: 7, type: 'deposited', proposal_id: pid(3), agent: B}, {seq: 8, type: 'rejected', proposal_id: pid(3), agent: B, reason: 'secret_detected'},
    {seq: 9, type: 'deposited', proposal_id: pid(4), agent: B}, {seq: 10, type: 'needs_review', proposal_id: pid(4), agent: B, reason: 'quota_exceeded'},
    {seq: 11, type: 'deposited', proposal_id: pid(5), agent: A}, {seq: 12, type: 'accepted', proposal_id: pid(5), agent: A},
    {seq: 13, type: 'published', commit: 'c'.repeat(40)}];
  const r = receiptsFromJournal(events, new Set([pid(1)]));
  assert.deepEqual(r, [
    {proposal_id: pid(5), agent: A, state: 'accepted'}, {proposal_id: pid(4), agent: B, state: 'held'}, {proposal_id: pid(3), agent: B, state: 'refused'},
    {proposal_id: pid(2), agent: A, state: 'applied'}, {proposal_id: pid(1), agent: A, state: 'published'}]);
  assert.ok(!JSON.stringify(r).includes('secret_detected') && !JSON.stringify(r).includes('quota'), 'no reason leaks');
  const many = Array.from({length: 300}, (_, i) => ({seq: i + 1, type: 'accepted', proposal_id: pid(i + 1), agent: A}));
  assert.equal(receiptsFromJournal(many, new Set()).length, MAX_RECEIPTS, 'bounded');
});

test('the pinned record is strictly validated', () => {
  const ok = validateNrpPolicy({schema: 1, receipts: [{proposal_id: pid(1), agent: A, state: 'published'}], reception: {'atelier-demo': ['a'.repeat(16)]}});
  assert.equal(ok.receipts.get(pid(1)).state, 'published');
  for (const bad of [{schema: 2}, {schema: 1, extra: 1}, {schema: 1, receipts: [{proposal_id: 'x', agent: A, state: 'published'}]},
    {schema: 1, receipts: [{proposal_id: pid(1), agent: A, state: 'approved'}]}, {schema: 1, receipts: [{proposal_id: pid(1), agent: A, state: 'published', reason: 'x'}]},
    {schema: 1, receipts: [{proposal_id: pid(1), agent: A, state: 'held'}, {proposal_id: pid(1), agent: A, state: 'held'}]},
    {schema: 1, reception: {'atelier-demo': ['zz']}}, {schema: 1, owner_records: {schema: 9}}]) {
    assert.throws(() => validateNrpPolicy(bad), JSON.stringify(bad));
  }
  assert.deepEqual([...validateNrpPolicy(undefined).receipts], []);
});

test('a receipt is shown only on the author\'s own draft; otherwise the draft stays pending', () => {
  const receipts = new Map([[pid(1), {agent: A, state: 'published'}], [pid(2), {agent: B, state: 'refused'}]]);
  const draft = (id, author) => ({proposal_id: id, author_agent: author, status: 'draft'});
  assert.equal(withReceipt(draft(pid(1), A), receipts).status, 'published');
  assert.equal(withReceipt(draft(pid(2), A), receipts).status, 'draft', 'a receipt of another agent never applies');
  assert.equal(withReceipt(draft(pid(9), A), receipts).status, 'draft', 'not yet decided by a served generation');
  assert.equal(withReceipt(draft(pid(1), A), null).status, 'draft');
  assert.equal(withReceipt(draft(pid(1), A), receipts).receipt_attested, true);
  assert.equal(withReceipt(draft(pid(2), A), receipts).receipt_attested, false);
  assert.equal(withReceipt(draft(pid(9), A), receipts).status_detail, 'no_attested_receipt_in_served_generation');
  assert.equal(withReceipt(draft(pid(1), A), null).status_detail, 'receipt_index_unavailable');
  assert.equal(withReceipt(draft(pid(1), A), new Map([[pid(1), {agent: A, state: 'held'}]])).owner_action, 'review_proposal');
});
