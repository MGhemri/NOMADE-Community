// Assembles the Home proposal surface from the pieces tested one by one. Used by app-home-connector.mjs
// (only when a `propose` profile exists) and by the OAuth recipe, so both run the same composition.
import {oauthGrantAuthority} from './doc-grant-authority.mjs';
import {verifiedTreeReader} from './doc-tree-provider.mjs';
import {openHomeProposeGateway} from './home-propose-gateway.mjs';
import {createOAuthResource} from './oauth-resource.mjs';
import {makeServer} from './server.mjs';

export const HOME_PROPOSE_ROUTES = Object.freeze(new Map([
  ['/vault/propose/mcp', '/vault/mcp'],
  ['/.well-known/oauth-protected-resource/vault/propose/mcp', '/.well-known/oauth-protected-resource/vault/mcp']
]));

export function buildHomeProposer({profile, identity, authorization, introspection, pool, encryptionKey, repoDir, current, generationConsent, projectMap, limitActor = null, agentMemory = null, memoryProposers = []}) {
  if (!profile || !identity?.proposeResource) throw Error('Home proposal profile and identity required');
  const oauth = createOAuthResource({
    issuer: authorization.issuer, introspectionClientId: introspection.clientId, introspectionClientSecret: introspection.clientSecret,
    clients: new Map(profile.proposers.map(p => [p.client, {id: p.agent, scopes: ['mcp:propose']}])), account: 'owner', secure: true, vaultResource: true,
    internalIntrospect: authorization.introspect, homeConnectorOrigin: identity.origin, homeProposer: true
  });
  const tools = openHomeProposeGateway({
    profile: {...profile, proposers: [...profile.proposers, ...memoryProposers]}, agentMemory, pool, encryptionKey, reader: verifiedTreeReader({repoDir, current}), authenticateRequest: oauth.authenticate,
    // The OAuth store is the only authority: no manual registry in the connected path.
    authorization: oauthGrantAuthority({pool, consentNow: generationConsent}), generationConsent, projectMap,
    // Receipts come only from the generation actually served (attested), never from the runner directly.
    receipts: () => current()?.receipts ?? null
  });
  const gateway = makeServer({hosts: new Set([identity.host]), origin: identity.origin, mode: 'home-connector-preview', vaultOnly: true, ...tools, resourceMetadata: oauth.metadata, limitActor});
  const handler = gateway.listeners('request')[0];
  return {
    handles: url => HOME_PROPOSE_ROUTES.has(url),
    handle(req, res) { req.url = HOME_PROPOSE_ROUTES.get(req.url); return handler(req, res); },
    tools,
    gateway
  };
}
