// Home proposal gateway (opt-in, OFF unless an exact `propose` profile is configured).
//
// Composes what already exists, without a second mechanism:
//   - the proposer OAuth resource (distinct audience /vault/propose/mcp, scope mcp:propose only)
//     whose `authenticate` introspects EVERY request (revocation is immediate at deposit);
//   - the OAuth grant of the request, verified in the OAuth store at every proposal call (revoked or unknown = refused),
//     and recorded (hash only) with the deposit together with the documentary consent generation it was made under;
//   - VaultProposalJournal (encrypted, idempotent) with the verified Git tree reader and the
//     profile's draft quota.
// Reader and proposer never share an actor, a client, an audience, a consent or a tool catalogue.
import {HOME_PROPOSER_AGENT, requireHomeProposer} from './home-propose-profile.mjs';
import {problem} from './operation-journal.mjs';
import {VaultProposalJournal, proposalSpecs} from './vault-proposals.mjs';
import {projectExists, projectInit} from './project-init.mjs';

const projectInitSpec = Object.freeze({
  ...proposalSpecs.vault_propose_note,
  properties: {
    ...Object.fromEntries(['project_id', 'name', 'objective', 'base_commit_sha', 'idempotency_key'].map(name => [name, {type: 'string'}])),
    summary: {type: 'string', maxLength: 500},
    blockers: {type: 'array', maxItems: 20, items: {type: 'string', maxLength: 500}},
    next_actions: {type: 'array', maxItems: 20, items: {type: 'string', maxLength: 500}}
  },
  required: ['project_id', 'name', 'objective', 'base_commit_sha', 'idempotency_key'],
  description: 'Create a project with its initial summary, blockers and next actions in one submission. Requires project creation permission. The project and initial content become visible together when the runner publishes them.'
});

// Receipt state of the author's own drafts (EX-33): `draft` until the served generation records a
// decision; then accepted, applied, published (carried by the served generation), refused or held.
// A receipt applies only when its agent is the draft's author (same authenticated identity).
export function withReceipt(item, receipts) {
  const r = receipts?.get(item?.proposal_id);
  if (!item || typeof item !== 'object' || !item.proposal_id) return item;
  if (r && r.agent === item.author_agent) return {...item, status: r.state, receipt_attested: true, ...(r.state === 'held' ? {owner_action: 'review_proposal'} : {})};
  return {...item, receipt_attested: false, status_detail: receipts ? 'no_attested_receipt_in_served_generation' : 'receipt_index_unavailable'};
}

export function openHomeProposeGateway({profile, pool, encryptionKey, reader, authenticateRequest, authorization, generationConsent, projectMap, receipts = () => null, agentMemory = null}) {
  if (!profile || !profile.proposers?.length || typeof authenticateRequest !== 'function' || typeof authorization?.requireActive !== 'function' || typeof generationConsent !== 'function'
      || typeof reader?.snapshot !== 'function') throw Error('Home proposal profile, authentication, tree reader and authorization status required');
  const allowProjectInit = profile.proposers.some(p => p.projectInit);
  if (allowProjectInit && typeof projectMap !== 'function') throw Error('Project creation requires the served project map');
  const journal = new VaultProposalJournal({pool, reader, encryptionKey, capacity: profile.maxDrafts, allowProjectInit});
  const toolSpecs = Object.freeze({...Object.fromEntries(profile.tools.map(name => [name, proposalSpecs[name]])),
    ...(allowProjectInit ? {project_init: projectInitSpec} : {})});
  const canInit = actor => profile.proposers.some(p => p.projectInit && p.client === actor.clientId && p.agent === actor.id);
  return {
    toolSpecs,
    allowedTool: (actor, name) => name !== 'project_init' || canInit(actor),
    memory: Object.freeze({
      async call(actor, name, args) {
        requireHomeProposer(actor, profile);
        if (!Object.hasOwn(toolSpecs, name)) throw problem(404, 'Unknown proposal operation');
        if (agentMemory && ['project_init', 'vault_propose_note'].includes(name)) {
          let settings;
          try { settings = (await agentMemory.read()).agents[profile.proposers.find(p => p.client === actor.clientId).who]; }
          catch { throw problem(503, 'Assistant policy unavailable'); }
          if (!settings?.deposit || name === 'project_init' && !settings.create)
            throw problem(403, 'Operation disabled in assistant policy');
        }
        // Unknown or revoked state refuses before any storage access.
        let consentRef;
        try { consentRef = await generationConsent(); await authorization.requireActive(actor, consentRef); }
        catch (e) { throw e.status ? e : problem(503, 'Authorization state unavailable'); }
        // Proof travels with the actor into the journal (non-enumerable: never serialized into a tool answer).
        const bound = Object.defineProperties({id: actor.id, clientId: actor.clientId, scopes: actor.scopes}, {
          grantRef: {value: actor.grantRef, enumerable: false}, consentRef: {value: consentRef, enumerable: false}});
        let beforeCreate;
        if (name === 'project_init') {
          if (!canInit(actor)) throw problem(403, 'Project creation permission required');
          if (!args || typeof args !== 'object' || Array.isArray(args) ||
              Object.keys(args).some(key => !Object.hasOwn(projectInitSpec.properties, key)) ||
              projectInitSpec.required.some(key => typeof args[key] !== 'string')) throw problem(400, 'Invalid project creation arguments');
          const spec = projectInit(args);
          const base = args.base_commit_sha;
          beforeCreate = () => {
            const map = projectMap();
            if (map?.approved_commit !== base) throw problem(409, 'Approved base changed');
            if (projectExists(spec, map.projects)) throw problem(409, 'Project already exists');
          };
          name = 'vault_propose_note';
          args = {operation: 'project-init', target_path: spec.target, base_commit_sha: args.base_commit_sha, proposed_content: spec.content,
            rationale: 'Project creation requested', idempotency_key: args.idempotency_key};
        } else if (name === 'vault_propose_note' && args?.operation === 'project-init') {
          throw problem(403, 'Use the authorized project creation action');
        }
        const result = await journal.call(bound, name, args, {beforeCreate});
        const known = receipts();
        if (Array.isArray(result?.proposals)) return {...result, proposals: result.proposals.map(p => withReceipt(p, known))};
        if (result?.proposal) return {...result, proposal: withReceipt(result.proposal, known)};
        return withReceipt(result, known);
      }
    }),
    async authenticateRequest(req) {
      const granted = await authenticateRequest(req);
      if (!granted) return null;
      const actor = Object.defineProperty({id: granted.id, clientId: granted.clientId, scopes: [...granted.scopes]}, 'grantRef', {value: granted.grantRef, enumerable: false});
      requireHomeProposer(actor, profile);
      return actor;
    }
  };
}

export {HOME_PROPOSER_AGENT};
