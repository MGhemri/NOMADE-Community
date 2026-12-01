// NRP-lite publication record (docs/NOMADE_NRP_LITE.md §4.4, §6, §7), carried in the pinned
// generation policy (mcp-policy.json `nrp`, covered by policySha256): owner records
// (arbitrations, attested moves), the attested reception order of reports per project
// (journal order, newest first) and deposit receipts. Built only by the publication chain.
import {validateOwnerRecords, validateReception} from '../packages/nomade-context/index.mjs';

export const RECEIPT_STATES = Object.freeze(['accepted', 'applied', 'published', 'refused', 'held']);
export const MAX_RECEIPTS = 200;
const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const agentRe = /^[a-z0-9][a-z0-9_-]{1,63}$/;

export function validateNrpPolicy(nrp) {
  if (nrp === undefined) return Object.freeze({ownerRecords: validateOwnerRecords(null), reception: validateReception(null), receipts: new Map(), raw: Object.freeze({owner_records: null, reception: null})});
  if (!nrp || typeof nrp !== 'object' || Array.isArray(nrp) || nrp.schema !== 1 || Object.keys(nrp).some(k => !['schema', 'owner_records', 'reception', 'receipts'].includes(k))) throw Error('Invalid NRP publication record');
  const receipts = new Map();
  const list = nrp.receipts ?? [];
  if (!Array.isArray(list) || list.length > MAX_RECEIPTS) throw Error('Invalid NRP receipts');
  for (const r of list) {
    if (!r || typeof r !== 'object' || Object.keys(r).length !== 3 || !uuidRe.test(r.proposal_id) || !agentRe.test(r.agent) || !RECEIPT_STATES.includes(r.state) || receipts.has(r.proposal_id)) throw Error('Invalid NRP receipts');
    receipts.set(r.proposal_id, Object.freeze({agent: r.agent, state: r.state}));
  }
  return Object.freeze({ownerRecords: validateOwnerRecords(nrp.owner_records ?? null), reception: validateReception(nrp.reception ?? null), receipts,
    raw: Object.freeze({owner_records: nrp.owner_records ?? null, reception: nrp.reception ?? null})});
}

// Receipt state of each proposal from the runner journal (last decisive event wins). `published`
// only for reports carried by the generation being built; refusals carry no reason (no leak).
export function receiptsFromJournal(events, publishedIds) {
  const last = new Map();
  const STATE = {accepted: 'accepted', owner_approved: 'accepted', applied: 'applied', recovered: 'applied', duplicate: 'applied',
    rejected: 'refused', owner_rejected: 'refused', revoked_during_apply: 'refused', conflict: 'refused', needs_review: 'held'};
  for (const e of events) {
    if (!uuidRe.test(e.proposal_id ?? '') || !Object.hasOwn(STATE, e.type)) continue;
    const prev = last.get(e.proposal_id);
    last.set(e.proposal_id, {agent: e.agent ?? prev?.agent, state: STATE[e.type], seq: e.seq});
  }
  const out = [];
  for (const [proposal_id, r] of last) {
    if (!agentRe.test(r.agent ?? '')) continue;
    out.push({proposal_id, agent: r.agent, state: r.state === 'applied' && publishedIds.has(proposal_id) ? 'published' : r.state, seq: r.seq ?? 0});
  }
  return out.sort((a, b) => b.seq - a.seq).slice(0, MAX_RECEIPTS).map(({seq, ...r}) => r);
}
