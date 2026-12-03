// Agent identities served by NOMADE Home (AUD-13). An agent identity is the actor id
// the server derives from an OAuth client; it appears in journals and in the
// `agent:` field of published reports. Never chosen by the agent.
// - generic (default, new installations): nomade-<agent>-reader / nomade-<agent>-proposer
// - legacy (existing installations, config.identities = "legacy"): historical names,
//   kept exactly so that existing journals, policies and reports stay consistent.
// OAuth client ids are unchanged in both profiles (they bind consents and grants).
const profiles = Object.freeze({
  generic: Object.freeze({
    reader: Object.freeze({chatgpt: 'nomade-chatgpt-reader', claude: 'nomade-claude-reader', antigravity: 'nomade-antigravity-reader'}),
    proposer: Object.freeze({chatgpt: 'nomade-chatgpt-proposer', claude: 'nomade-claude-proposer', antigravity: 'nomade-antigravity-proposer'})
  }),
  legacy: Object.freeze({
    reader: Object.freeze({chatgpt: 'home-preview-chatgpt-reader', claude: 'home-preview-claude-reader', antigravity: 'home-preview-antigravity-reader'}),
    proposer: Object.freeze({chatgpt: 'home-preview-chatgpt-proposer', claude: 'home-preview-claude-proposer', antigravity: 'home-preview-antigravity-proposer'})
  })
});
export const HOME_IDENTITY_PROFILES = profiles;
export const HOME_PROPOSER_CLIENTS = Object.freeze({chatgpt: 'nomade-home-chatgpt-proposer', claude: 'nomade-home-claude-proposer', antigravity: 'nomade-home-antigravity-proposer'});

export const HOME_MEMORY_CLIENTS = Object.freeze(Object.fromEntries(
  Object.keys(HOME_PROPOSER_CLIENTS).map(name => [name, 'nomade-home-' + name + '-memory'])));

export function isHomeMemoryClient(agent, client) {
  return Object.values(profiles).some(profile => Object.entries(profile.proposer)
    .some(([name, id]) => agent === id && client === HOME_MEMORY_CLIENTS[name]));
}

// Every Home proposer identity of BOTH profiles, mapped to its OAuth client. Safe to
// accept both: the actor id is always derived by the server from the client.
export const HOME_PROPOSER_IDENTITIES = Object.freeze(Object.fromEntries(Object.values(profiles).flatMap(p =>
  Object.entries(p.proposer).map(([who, agent]) => [agent, HOME_PROPOSER_CLIENTS[who]]))));

// Live bindings, selected once per process before any wiring (default: generic).
let chosen = null;
export let documentaryReader = profiles.generic.reader.chatgpt;
export let claudeDocumentaryReader = profiles.generic.reader.claude;
export let antigravityDocumentaryReader = profiles.generic.reader.antigravity;
export let HOME_PROPOSER_AGENT = profiles.generic.proposer.chatgpt;
export let HOME_PROPOSERS = proposersOf('generic');
function proposersOf(name) {
  return Object.freeze(Object.fromEntries(Object.keys(HOME_PROPOSER_CLIENTS).map(who =>
    [who, Object.freeze({client: HOME_PROPOSER_CLIENTS[who], agent: profiles[name].proposer[who]})])));
}

export function parseIdentityProfile(value) {
  if (value === undefined) return 'generic';
  if (!Object.hasOwn(profiles, value)) throw Error('Invalid identities profile: "generic" (default) or "legacy"');
  return value;
}

export function useHomeIdentityProfile(name) {
  const p = parseIdentityProfile(name);
  if (chosen !== null && chosen !== p) throw Error('The identity profile is chosen once per process');
  chosen = p;
  documentaryReader = profiles[p].reader.chatgpt;
  claudeDocumentaryReader = profiles[p].reader.claude;
  antigravityDocumentaryReader = profiles[p].reader.antigravity;
  HOME_PROPOSER_AGENT = profiles[p].proposer.chatgpt;
  HOME_PROPOSERS = proposersOf(p);
  return p;
}
