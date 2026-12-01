// Authorization of a deposited proposal, decided by the REAL OAuth authority's storage (no parallel registry).
//
// A proposal carries `grant_ref` = SHA-256 of the OAuth grant id, set from the introspected access token at
// deposit time (never a bearer, never the grant id), inside the authenticated ciphertext and the export manifest.
// Whether that grant was REVOKED is read, on every check and without cache, from the table the OAuth adapter writes
// when a grant is destroyed (`aimh_oidc_revoked_grants`; the adapter runs with protectGrantRevocation in Home, so every
// destroy / revokeByGrantId / replay-detection leaves a durable tombstone):
//   - tombstone present                                              -> false (refusal)
//   - no tombstone                                                   -> active (a grant that merely EXPIRED is not revoked:
//                                                                       the deposit was authorized when it was made)
//   - no grant proof on the proposal, malformed, or store unreadable -> UNKNOWN -> throws (fail closed)
// Two grants of one client are independent: each proposal is judged by its own grant_ref.
//
// `consent_ref` is the documentary consent (generation) the deposit was made under. When `consentNow` is given,
// a proposal made under another generation is refused (`consent_superseded`): consent is never carried over.
import {AuthorizationUnknown} from './doc-authorization-status.mjs';

const hex64 = /^[a-f0-9]{64}$/;
export class GrantRefused extends Error { constructor(code) { super('Proposal authorization refused: ' + code); this.code = code; this.status = 403; } }

export function oauthGrantAuthority({pool, consentNow = null, acceptBase = null}) {
  if (typeof pool?.query !== 'function' || (consentNow !== null && typeof consentNow !== 'function') || (acceptBase !== null && typeof acceptBase !== 'function')) throw Error('Grant authority requires the OAuth store pool');
  // Returns {ok:true} | {ok:false, code}; throws AuthorizationUnknown when it cannot tell.
  async function judge({grantRef, consentRef, baseCommit}) {
    if (typeof grantRef !== 'string' || !hex64.test(grantRef)) throw new AuthorizationUnknown('no grant proof');
    let rows;
    try { rows = await pool.query('SELECT COUNT(*) AS n FROM aimh_oidc_revoked_grants WHERE grant_hash=?', [grantRef]); }
    catch { throw new AuthorizationUnknown('OAuth store unavailable'); }
    const n = Array.isArray(rows) && rows.length === 1 ? Number(rows[0]?.n) : NaN;
    if (!Number.isSafeInteger(n) || n < 0 || n > 1) throw new AuthorizationUnknown('OAuth store answer invalid');
    if (n === 1) return {ok: false, code: 'grant_revoked'};
    if (consentNow) {
      let current;
      try { current = await consentNow(); } catch { throw new AuthorizationUnknown('consent unavailable'); }
      if (typeof current !== 'string' || !hex64.test(current)) throw new AuthorizationUnknown('consent unavailable');
      if (consentRef !== current) return {ok: false, code: 'consent_superseded'};
    }
    // Durable consent: the draft's base must be a VERIFIED commit of the approved lineage (never silently rebased).
    if (acceptBase) {
      let accepted;
      try { accepted = await acceptBase(baseCommit); } catch { throw new AuthorizationUnknown('base unverifiable'); }
      if (accepted !== true) return {ok: false, code: 'base_unverified'};
    }
    return {ok: true};
  }
  return Object.freeze({
    requiresGrantProof: true,
    // Applicator: second argument is the manifest entry (or the journaled copy of its proof fields).
    async isAgentActive(_agent, proof) { return (await judge({grantRef: proof?.grant_ref, consentRef: proof?.consent_ref, baseCommit: proof?.base_commit_sha})).ok; },
    async verdict(proof) { return judge({grantRef: proof?.grant_ref, consentRef: proof?.consent_ref, baseCommit: proof?.base_commit_sha}); },
    // Gateway: the authenticated actor of the current request.
    async requireActive(actor, consentRef) {
      const v = await judge({grantRef: actor?.grantRef, consentRef});
      if (!v.ok) throw new GrantRefused(v.code);
    }
  });
}
