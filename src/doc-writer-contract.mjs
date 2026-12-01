// Contract between the applicator and the place notes are created in.
//
// The applicator only ever needs three operations, all create-only:
//   read(rel)                              -> {sha256} | null        (null when absent)
//   createExclusive(rel, buffer, options)  -> {created: boolean}     (never overwrites; created:false when it exists)
//   cleanTemp(rel, {tmpName})              -> void                   (remove ONLY the caller's own leftover temporary)
// options = {tmpName, provenance: {agent, proposal_id, policy_version, claim: 'agent_claim'}}
//
// An adapter for the local Obsidian MCP server is expected to map these onto
// its own exclusive creation, locks, snapshots, transactions and audit log,
// and must not add a second lock on the same target nor perform a second
// write or hand-off. patch/append/write/restore/handoff are NOT part of the
// contract and are never reachable through it. `provenance.agent` is a claim
// attributed by the owner-authenticated export, not an identity of the local
// tool; adapters record it as such.
export const WRITER_OPERATIONS = Object.freeze(['read', 'createExclusive', 'cleanTemp']);

const SAFE_REL = /^(?:[A-Za-z0-9_][A-Za-z0-9_. -]*\/)+[A-Za-z0-9_][A-Za-z0-9_. -]*$/;
export function assertSafeRel(rel) {
  if (typeof rel !== 'string' || rel.length > 240 || !SAFE_REL.test(rel) || rel.split('/').some(p => p === '.' || p === '..' || p.endsWith('.') || p.startsWith('.')))
    throw Object.assign(Error('Unsafe relative path'), {code: 'UNSAFE_PATH'});
  return rel;
}

export function sealWriter(writer) {
  for (const op of WRITER_OPERATIONS) if (typeof writer?.[op] !== 'function') throw Error(`Writer lacks ${op}`);
  // Only the contract surface is handed to the applicator.
  return Object.freeze({
    read: async rel => writer.read(assertSafeRel(rel)),
    createExclusive: async (rel, buffer, options) => writer.createExclusive(assertSafeRel(rel), buffer, options),
    cleanTemp: async (rel, options) => writer.cleanTemp(assertSafeRel(rel), options)
  });
}
