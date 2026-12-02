// mcp:propose on NOMADE Home: configuration and actor gates for the proposer
// profile. OFF unless an exact `propose` profile is configured; wired by
// src/home-propose-wiring.mjs and app-home-connector.mjs. Proposers never share a
// client, consent, audience or tool catalogue with the readers, and never read.
import {createHash} from 'node:crypto';
import {problem} from './operation-journal.mjs';

export const HOME_PROPOSER_CLIENT = 'nomade-home-chatgpt-proposer';
// One independent proposal identity per agent: own client, own actor, own consent, own quota key in the owner policy.
// Same audience and scope for all three; none of them reads, and none widens the reader of the same agent.
// Agent ids are live bindings of the identity profile chosen at startup (AUD-13); clients never change.
import {HOME_PROPOSER_AGENT, HOME_PROPOSERS} from './home-agent-ids.mjs';
export {HOME_PROPOSER_AGENT, HOME_PROPOSERS};
export const HOME_PROPOSE_TOOLS = Object.freeze(['vault_propose_note', 'vault_list_proposals', 'vault_get_proposal', 'vault_submit_report']);
const KEYS = ['enabled', 'store', 'documentaryConsent', 'policyVersion', 'maxDrafts'];
const OPTIONAL = ['identities', 'projectInitIdentities'];
const digest = /^[a-f0-9]{64}$/;

export function homeProposeConfig(config, cloud, documentary, {deferBinding = false, claude = null, antigravity = null} = {}) {
  const input = config.propose;
  if (input === undefined) return null;
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !KEYS.includes(k) && !OPTIONAL.includes(k)) || KEYS.some(k => !Object.hasOwn(input, k))
      || input.enabled !== true || input.store !== 'mariadb' || !digest.test(input.documentaryConsent)
      || typeof input.policyVersion !== 'string' || !/^[A-Za-z0-9._-]{1,40}$/.test(input.policyVersion)
      || !Number.isSafeInteger(input.maxDrafts) || input.maxDrafts < 1 || input.maxDrafts > 250
      || config.sessionRefresh === true)
    throw Error('Invalid Home proposal configuration');
  // Proposals are tied to the exact documentary snapshot the owner approved. With controlled refresh (`deferBinding`) the
  // binding is checked against the SERVED generation once the service has started (see `assertServed`), never skipped.
  if (!documentary || (!deferBinding && documentary.consent !== input.documentaryConsent)) throw Error('Home proposal consent does not match the documentary profile');
  // The proposal consent is a pure function of the documentary generation consent: a new generation => a new proposal consent
  // => every earlier proposer grant stops applying until the owner consents again. Nothing is carried over.
  const identities = input.identities ?? ['chatgpt'];
  if (!Array.isArray(identities) || !identities.length || identities.length > 3 || new Set(identities).size !== identities.length || identities.some(w => !Object.hasOwn(HOME_PROPOSERS, w))
      || (identities.includes('chatgpt') && cloud?.clientId !== 'nomade-home-chatgpt')
      || (identities.includes('claude') && !claude) || (identities.includes('antigravity') && !antigravity)) throw Error('Invalid Home proposal identities');
  const callback = {chatgpt: cloud?.redirectUri, claude: claude?.redirectUri, antigravity: antigravity?.redirectUri};
  const projectInitIdentities = input.projectInitIdentities ?? [];
  if (!Array.isArray(projectInitIdentities) || new Set(projectInitIdentities).size !== projectInitIdentities.length ||
      projectInitIdentities.some(who => !identities.includes(who))) throw Error('Invalid Home project creation identities');
  const canInit = who => projectInitIdentities.includes(who);
  const consentOf = (documentaryConsent, who) => createHash('sha256').update(JSON.stringify([HOME_PROPOSERS[who].client, callback[who], documentaryConsent, input.policyVersion, input.maxDrafts, 'mcp:propose', ...(canInit(who) ? ['project-init'] : [])])).digest('hex');
  const primary = identities.includes('chatgpt') ? 'chatgpt' : identities[0];
  const consentFor = (documentaryConsent, who = primary) => consentOf(documentaryConsent, who);
  const assertServed = servedConsent => { if (servedConsent !== input.documentaryConsent) throw Error('Home proposal consent does not match the served documentary generation'); };
  const proposers = Object.freeze(identities.map(who => Object.freeze({who, client: HOME_PROPOSERS[who].client, agent: HOME_PROPOSERS[who].agent, ...(canInit(who) ? {projectInit: true} : {})})));
  return Object.freeze({...input, identities, proposers, client: HOME_PROPOSERS[primary].client, agent: HOME_PROPOSERS[primary].agent,
    scopes: Object.freeze(['mcp:propose']), tools: HOME_PROPOSE_TOOLS,
    consent: consentFor(input.documentaryConsent), consentFor, assertServed});
}

export function requireHomeProposer(actor, profile) {
  const ok = profile?.proposers?.some(p => p.agent === actor?.id && p.client === actor.clientId);
  if (!ok || actor.scopes?.length !== 1 || actor.scopes[0] !== 'propose') throw problem(403, 'Proposal permission required');
}

// A catalogue may offer reading or proposing, never both under one client.
export function assertDisjointCatalogue(readTools, proposeTools = HOME_PROPOSE_TOOLS) {
  if (readTools.some(t => proposeTools.includes(t))) throw Error('Read catalogue must not expose proposal tools');
}
