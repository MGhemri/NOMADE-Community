import {createHash} from 'node:crypto';
import {isAbsolute, normalize} from 'node:path';
import {openHomeLocalVaultSnapshot} from './home-local-vault.mjs';
import {problem} from './operation-journal.mjs';
import {ApprovedVaultMemory} from './home-documentary-memory.mjs';
import {antigravityClientId, claudeClientId} from './home-connector-identity.mjs';

// Reader identities: live bindings of the identity profile chosen at startup (AUD-13).
import {HOME_MEMORY_CLIENTS, antigravityDocumentaryReader, claudeDocumentaryReader, documentaryReader} from './home-agent-ids.mjs';
export {antigravityDocumentaryReader, claudeDocumentaryReader, documentaryReader};
const digest = /^[a-f0-9]{64}$/;
const pins = ['manifestSha256', 'projectMapSha256', 'policySha256'];

export function documentaryConfig(config, cloud, claude = null, antigravity = null) {
  const input = config.documentary;
  if (input === undefined) {
    if (claude || antigravity) throw Error('Claude and Antigravity Home require a pinned documentary profile');
    return null;
  }
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 6 ||
      (cloud != null && cloud.clientId !== 'nomade-home-chatgpt') || config.sessionRefresh === true ||
      typeof input.root !== 'string' || !isAbsolute(input.root) || normalize(input.root) !== input.root ||
      !/^[a-f0-9]{40}$/.test(input.commit) || !/^[a-f0-9]{32}$/.test(input.activation) ||
      pins.some(name => !digest.test(input[name]))) throw Error('Invalid Home documentary configuration');
  const consent = createHash('sha256').update(JSON.stringify([
    ...(cloud ? [cloud.clientId, cloud.redirectUri] : ['nomade-documentary-generation-v1']),
    input.commit, input.activation, ...pins.map(k => input[k])
  ])).digest('hex');
  const claudeConsent = claude && createHash('sha256').update(JSON.stringify([
    claude.clientId, claude.redirectUri, claude.activation, input.commit, input.activation, ...pins.map(k => input[k])
  ])).digest('hex');
  const antigravityConsent = antigravity && createHash('sha256').update(JSON.stringify([
    antigravity.clientId, antigravity.redirectUri, antigravity.activation, input.commit, input.activation, ...pins.map(k => input[k])
  ])).digest('hex');
  return Object.freeze({...input, consent, ...(cloud ? {chatgptConsent: consent} : {}),
    ...(claudeConsent ? {claudeConsent} : {}),
    ...(antigravityConsent ? {antigravityConsent} : {})});
}

export function requireDocumentaryReader(actor, profile) {
  const isClient = (name, id) => actor.clientId === id || actor.clientId === HOME_MEMORY_CLIENTS[name];
  const chatgpt = profile?.chatgptConsent && actor?.id === documentaryReader && isClient('chatgpt', 'nomade-home-chatgpt');
  const claude = profile?.claudeConsent && actor?.id === claudeDocumentaryReader && isClient('claude', claudeClientId);
  const antigravity = profile?.antigravityConsent && actor?.id === antigravityDocumentaryReader && isClient('antigravity', antigravityClientId);
  const combined = Object.values(HOME_MEMORY_CLIENTS).includes(actor?.clientId);
  if ((!chatgpt && !claude && !antigravity) || !actor.scopes?.includes('read') || (!combined && actor.scopes.length !== 1) ||
      actor.scopes.some(scope => scope !== 'read' && !(combined && scope === 'propose'))) {
    throw problem(403, 'Vault permission required');
  }
}

export async function openHomeDocumentaryProjection(profile, {serviceOwnership = true} = {}) {
  const snapshot = await openHomeLocalVaultSnapshot(profile.root, {pin:profile, serviceOwnership});
  const {reader, projectMap} = snapshot;
  const readerIds = [];
  if (profile.chatgptConsent) readerIds.push(documentaryReader);
  if (profile.claudeConsent) readerIds.push(claudeDocumentaryReader);
  if (profile.antigravityConsent) readerIds.push(antigravityDocumentaryReader);
  const base = new ApprovedVaultMemory(reader, {projectMap, readerIds});
  const memory = Object.freeze({
    async call(actor, name, args) {
      requireDocumentaryReader(actor, profile);
      if (name === 'vault_bootstrap_memory') {
        if (args?.mode === 'full') throw problem(400, 'Use the project map and targeted reads');
        if (args && args.mode === undefined) args = {...args, mode:'project_map'};
      }
      return base.call(actor, name, args);
    }
  });
  return {...snapshot, memory};
}

export async function openHomeDocumentary(profile, options) {
  const {memory} = await openHomeDocumentaryProjection(profile, options);
  return memory;
}

export async function homeConnectorMemory(profile, readerIds, options) {
  if (profile) return openHomeDocumentary(profile,options);
  const commit = '2'.repeat(40);
  const path = '02_Projets/NOMADE_Home_Connecteur.md';
  const content = '# NOMADE Home\n\nProjet fictif pour la recette du connecteur.\n';
  const note = {path,bytes:Buffer.byteLength(content),sha256:createHash('sha256').update(content).digest('hex')};
  const reader = {
    commit,notes:new Map([[path,note]]),async snapshot() {},
    list: () => ({commit_sha:commit,notes:[note]}),
    read(wanted,offset) {
      if (wanted !== path) throw problem(404,'Unknown synthetic note');
      if (offset !== 0) throw problem(400,'Invalid note offset');
      return {...note,content,next_offset:null};
    },
    search(query,cursor) {
      if (!query.trim() || cursor !== 0) throw problem(400,'Invalid note search');
      const matches = `${path}\n${content}`.toLowerCase().includes(query.trim().toLowerCase()) ? [note] : [];
      return {commit_sha:commit,matches,next_cursor:null};
    }
  };
  const projectMap = {schema_version:1,approved_commit:commit,projects:[
    {id:'nomade-home-connector-preview',name:'NOMADE Home - recette du connecteur',status:'active',notes:[path]}
  ]};
  return new ApprovedVaultMemory(reader,{projectMap,readerIds});
}
