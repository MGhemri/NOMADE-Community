import {createPrivateKey, X509Certificate} from 'node:crypto';
import {existsSync} from 'node:fs';
import {lstat, readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createServer} from 'node:https';
import {isAbsolute, join} from 'node:path';
import mariadb from 'mariadb';
import {vaultSpecs} from './src/home-documentary-memory.mjs';
import {acceptsHomeConnectorRequest, homeConnectorIdentity, parseChatGptHomeClient, parseClaudeHomeClient, parseAntigravityHomeClient} from './src/home-connector-identity.mjs';
import {antigravityDocumentaryReader, claudeDocumentaryReader, documentaryConfig, documentaryReader, homeConnectorMemory, openHomeDocumentaryProjection} from './src/home-documentary-profile.mjs';
import {homeProposeConfig} from './src/home-propose-profile.mjs';
import {buildHomeProposer} from './src/home-propose-wiring.mjs';
import {HomeSnapshotService} from './src/home-snapshot-service.mjs';
import {durableConfig} from './src/home-durable-consent.mjs';
import {isAncestor} from './src/doc-tree-provider.mjs';
import {makeLocalAuthorization} from './src/local-authorization.mjs';
import {createOAuthResource} from './src/oauth-resource.mjs';
import {makeOwnerFactor} from './src/owner-factor.mjs';
import {makeOwnerPasskeys} from './src/owner-passkeys.mjs';
import {buildHomeAdmin, homeAdminIdentity, validateAdminUiConfig} from './src/home-admin-wiring.mjs';
import {makeRateLimiter, parseLimits} from './src/rate-limit.mjs';
import {makeHomeHandlers} from './src/home-listeners.mjs';
import {homeMemoryAuthorizationScopes, homeReaderAuthorizationScopes, parseHomeSessionRefresh} from './src/home-session-refresh.mjs';
import {composeHomeMemoryTools} from './src/home-memory-tools.mjs';
import {openAgentMemoryPolicy} from './src/home-agent-memory.mjs';
import {HOME_MEMORY_CLIENTS, useHomeIdentityProfile} from './src/home-agent-ids.mjs';
import {assertNoFixtureFlags, autoPublishActive, durableBannerActive, fixtureLabel, parseAutoPublish} from './src/home-consent-signals.mjs';
import {makeServer} from './src/server.mjs';

const mode = 'home-connector-preview';
const port = 18445;
const database = 'nomade_home_connector';
const localClient = 'nomade-home-preview-local';
const localCallback = 'http://127.0.0.1:18446/callback';
const resourceClient = 'nomade-home-preview-resource';
const scopes = ['mcp:read'];

async function protectedFile(root, name) {
  const path = join(root, name);
  const info = await lstat(path);
  if (!info.isFile() || info.uid !== 0 || info.nlink !== 1 || (info.mode & 0o037) || info.size > 65536) {
    throw Error('Invalid protected Home connector file');
  }
  return readFile(path, 'utf8');
}

async function start() {
  const directory = process.env.NOMADE_HOME_CONNECTOR_DIR;
  if (process.env.MEMORY_HUB_MODE !== mode || !directory || !isAbsolute(directory)) {
    throw Error('Explicit Home connector mode and configuration directory required');
  }
  const [raw, key, cert] = await Promise.all(['config.json', 'tls.key', 'tls.pem'].map(name => protectedFile(directory, name)));
  const config = JSON.parse(raw);
  if (config.profile !== mode || Object.hasOwn(config, 'ownerCredential') || !/^[a-f0-9]{48}$/.test(config.dbPassword)) {
    throw Error('Isolated Home connector configuration required');
  }
  // Agent identity profile, chosen once before any wiring: generic for new installations, legacy for existing ones (AUD-13).
  useHomeIdentityProfile(config.identities);
  const identity = homeConnectorIdentity(config.origin);
  // Publication and test labels shown at consent come from verified state only (AUD-14/16).
  const autoPublish = parseAutoPublish(config);
  assertNoFixtureFlags(config);
  const cloud = parseChatGptHomeClient(config.chatgptClient);
  const claude = parseClaudeHomeClient(config.claudeClient);
  const antigravity = parseAntigravityHomeClient(config.antigravityClient);
  // Transparent sessions: opt-in per reader, bounded (D8, AUD-35). Absent or false: no refresh token.
  const homeSessionRefresh = parseHomeSessionRefresh(config.sessionRefresh, {chatgpt: cloud, claude, antigravity});
  const documentaryDirectory = process.env.NOMADE_HOME_DOCUMENTARY_DIR;
  if (documentaryDirectory !== undefined && (!isAbsolute(documentaryDirectory) || Object.hasOwn(config, 'documentary'))) {
    throw Error('Separate protected documentary configuration required');
  }
  const readDocumentaryProfile = async () => documentaryConfig(documentaryDirectory === undefined ? config : {
    ...config, documentary:JSON.parse(await protectedFile(documentaryDirectory, 'documentary.json'))
  }, cloud, claude, antigravity);
  const documentary = await readDocumentaryProfile();
  const indexDirectory = process.env.NOMADE_HOME_CONTEXT_INDEX_DIR;
  if ((claude || antigravity) && indexDirectory === undefined) throw Error('Claude and Antigravity Home require the shared Context index');
  if (indexDirectory !== undefined && (!documentaryDirectory || !documentary)) {
    throw Error('Context requires a separate protected documentary activation');
  }
  // Optional, OFF unless configured. Proposals and refresh are separate opt-ins and may now coexist: the proposal consent follows the
  // served generation (a refresh moves it, so earlier proposer grants stop applying and the owner consents again; no restart needed).
  const proposeProfile = homeProposeConfig(config, cloud, documentary, {deferBinding: process.env.NOMADE_HOME_REFRESH_DIR !== undefined, claude, antigravity});
  const proposeDirectory = process.env.NOMADE_HOME_PROPOSE_DIR, referenceRepo = process.env.NOMADE_HOME_REFERENCE_REPO;
  const refreshDirectory = process.env.NOMADE_HOME_REFRESH_DIR;
  if (config.agentMemory !== undefined && (config.agentMemory !== true || !proposeProfile || !isAbsolute(refreshDirectory ?? '')))
    throw Error('Native assistant memory requires the publication runner and a proposal profile');
  const agentMemory = config.agentMemory ? openAgentMemoryPolicy(refreshDirectory) : null;
  if (agentMemory) await agentMemory.read();
  if (proposeDirectory !== undefined) throw Error('The manual proposal authorization registry no longer exists: authorization comes from the OAuth grant');
  if (proposeProfile && (!isAbsolute(referenceRepo ?? '') || !documentary)) throw Error('Home proposals need a reference repository and a documentary profile');
  if (!proposeProfile && !config.durable && referenceRepo !== undefined) throw Error('Home proposal paths without a proposal profile');
  if (refreshDirectory !== undefined && (!isAbsolute(refreshDirectory) || indexDirectory === undefined)) throw Error('Snapshot refresh needs an absolute directory and the Context index');
  // Optional durable consent (strict per-generation consent unless configured): needs refresh and the local reference repository.
  const durable = durableConfig(config.durable);
  const snapshotReaders = {chatgpt:cloud, claude, antigravity};
  const snapshotLineage = {clients:snapshotReaders, descendant:(ancestor, commit) => isAncestor({repoDir:referenceRepo, ancestor, commit})};
  const nativeReports = agentMemory && autoPublish && !durable ? snapshotLineage : null;
  if (durable && (refreshDirectory === undefined || !isAbsolute(referenceRepo ?? ''))) throw Error('Durable consent needs snapshot refresh and a reference repository');
  // Optional owner web UI, OFF unless config.adminUi is exactly {enabled:true, adminTokenHash, privatePort}.
  // It is served on its own private loopback listener only, never on the public MCP listener (AUD-01).
  const adminUi = validateAdminUiConfig(config.adminUi, {ownerCredentialHash:config.ownerCredentialHash, hasDocumentary:Boolean(documentary)});
  const adminIdentity = adminUi ? homeAdminIdentity(identity, adminUi.privatePort) : null;
  // Public MCP limits (AUD-31): global before any token introspection, then per authenticated actor.
  const limits = parseLimits(config.limits);
  const globalLimit = makeRateLimiter({max: limits.globalPerSecond, windowMs: 1000});
  const actorLimit = makeRateLimiter({max: limits.actorPerMinute, windowMs: 60000, maxKeys: 64});
  const limitActor = actor => actorLimit.take(actor.clientId ?? actor.id);
  const leaf = new X509Certificate(cert);
  if (!leaf.checkPrivateKey(createPrivateKey(key)) || !leaf.checkHost(identity.rpID, {wildcards: false, subject: 'never'})
    || Date.now() < Date.parse(leaf.validFrom) || Date.now() >= Date.parse(leaf.validTo)) {
    throw Error('Home connector certificate does not match the public identity');
  }
  const clients = documentary ? new Map() : new Map([[localClient, {id: 'home-preview-local-reader', scopes}]]);
  if (cloud) clients.set(cloud.clientId, {id:documentaryReader, scopes});
  if (claude) clients.set(claude.clientId, {id:claudeDocumentaryReader, scopes});
  if (antigravity) clients.set(antigravity.clientId, {id:antigravityDocumentaryReader, scopes});
  const memoryClients = agentMemory ? proposeProfile.proposers.map(p => ({clientId: HOME_MEMORY_CLIENTS[p.who], readerId: {chatgpt: cloud, claude, antigravity}[p.who].clientId, proposeId: p.client, proposer: p})) : [];
  for (const {clientId, readerId} of memoryClients) clients.set(clientId, {...clients.get(readerId), scopes: ['mcp:read','mcp:propose']});
  const memory = indexDirectory === undefined
    ? await homeConnectorMemory(documentary,[...clients.values()].map(client => client.id)) : null;
  let snapshotService = null;
  const consentOf = (who, fixed) => refreshDirectory === undefined ? fixed : () => snapshotService ? snapshotService.consentFor(who) : fixed;
  // UI-only read handle on the SAME pinned profile the agents are served (read-only, nothing is written).
  const needsProjection = adminUi || proposeProfile?.proposers.some(p => p.projectInit);
  const uiProjection = needsProjection && indexDirectory === undefined ? await openHomeDocumentaryProjection(documentary) : null;
  const pool = mariadb.createPool({host: '127.0.0.1', port: 3306, database, user: database,
    password: config.dbPassword, connectionLimit: 4, acquireTimeout: 3000});
  try {
    await pool.query('SELECT id FROM aimh_owner_factor WHERE id=1');
    await pool.query('SELECT grant_hash FROM aimh_oidc_revoked_grants LIMIT 0');
    await pool.query('SELECT id FROM aimh_owner_passkey_guard WHERE id=1');
    if (adminUi) await pool.query('SELECT session_hash FROM aimh_admin_sessions LIMIT 0'); // migration 005, required only for the UI
    const guard = req => acceptsHomeConnectorRequest(req, identity);
    const passkeys = makeOwnerPasskeys({pool, rpID: identity.rpID, origin: identity.origin});
    const secondFactor = makeOwnerFactor({pool, secret: Buffer.from(config.ownerTotpKey, 'base64url')});
    const authorization = makeLocalAuthorization({
      ui: Boolean(adminUi), pool, port: identity.port, clientId: localClient, redirectUri: localCallback, scopes, secure: true,
      acceptRequest: guard, ownerCredentialHash: config.ownerCredentialHash,
      encryptionKey: Buffer.from(config.encryptionKey, 'base64url'), csrfKey: Buffer.from(config.csrfKey, 'base64url'),
      cookieKey: config.cookieKey, jwks: config.jwks, introspectionClientId: resourceClient,
      introspectionClientSecret: config.introspectionSecret,
      secondFactor, passkeys,
      homeConnectorOrigin: identity.origin, homeChatGptClient: config.chatgptClient,
      homeDocumentary: Boolean(documentary),
      homeSessionRefresh, homeMemoryClients: memoryClients, homeMemoryRefresh: config.sessionRefresh !== false,
      // Functions under a controlled snapshot refresh, so a new generation moves each reader's consent (existing grants then stop applying).
      homeDocumentConsent: consentOf('chatgpt', documentary?.chatgptConsent),
      homeClaudeClient: config.claudeClient, homeClaudeConsent: consentOf('claude', documentary?.claudeConsent),
      homeAntigravityClient: config.antigravityClient, homeAntigravityConsent: consentOf('antigravity', documentary?.antigravityConsent),
      // One independent proposal identity per agent (own client, consent, quota key); same served generation, never the reader's grant.
      ...(proposeProfile ? {homeProposeClients: proposeProfile.proposers.map(p => ({clientId: p.client, projectInit: p.projectInit,
        consent: refreshDirectory === undefined ? proposeProfile.consentFor(proposeProfile.documentaryConsent, p.who) : () => proposeProfile.consentFor(snapshotService ? snapshotService.consent() : documentary.consent, p.who)}))} : {}),
      // Automatic publication is announced only with autoPublish configured, refresh enabled and a fresh runner heartbeat (AUD-14); manual otherwise.
      homeAutoPublish: () => autoPublishActive({autoPublish, refreshEnabled: refreshDirectory !== undefined}),
      // Durable text only once the served generation has been assessed durable; strict otherwise (AUD-15).
      homeDurable: () => durableBannerActive({durable:durable ?? nativeReports, assessment: snapshotService?.assessment() ?? null}),
      // Test label from the instance identity or the pinned projection served now, never from free configuration (AUD-16).
      homeFixture: () => fixtureLabel({origin: identity.origin, exists: existsSync,
        root: (typeof snapshotService?.current === 'function' ? snapshotService.current()?.generation?.root : null) ?? documentary?.root})
    });
    const oauth = createOAuthResource({issuer: authorization.issuer, introspectionClientId: resourceClient,
      introspectionClientSecret: config.introspectionSecret, clients, account: 'owner', secure: true, vaultResource: true,
      internalIntrospect: authorization.introspect, homeConnectorOrigin: identity.origin, homeMemory: Boolean(agentMemory)});
    let tools = {memory, toolSpecs:vaultSpecs, authenticateRequest:oauth.authenticate};
    if (indexDirectory !== undefined) {
      const {openHomeContextGateway} = await import('./src/home-context-gateway.mjs');
      if (refreshDirectory === undefined) {
        tools = await openHomeContextGateway({profile:documentary, readProfile:readDocumentaryProfile, indexDirectory,
          authenticateRequest:oauth.authenticate});
      } else {
        snapshotService = new HomeSnapshotService({enabled:true, readProfile:readDocumentaryProfile, stateFile:join(refreshDirectory, 'refresh-state.json'),
          durable:durable ? {...snapshotLineage, config:durable} : null, nativeReports,
          openGeneration:(profile, {isRetired}) => openHomeContextGateway({profile, indexDirectory, authenticateRequest:oauth.authenticate,
            readProfile:async () => isRetired() ? profile : readDocumentaryProfile()})});
        // First startup requires the owner pin to match. A restart can retain it across verified refresh orders.
        await snapshotService.start({proposalConsent: proposeProfile?.documentaryConsent});
        tools = snapshotService.facade();
        // Owner order: the protected order file is read only when the owner signals the service (SIGUSR2). Nothing is polled or pulled.
        process.on('SIGUSR2', async () => {
          try {
            const order = JSON.parse(await protectedFile(refreshDirectory, 'refresh-order.json'));
            await snapshotService.applyOrder(order);
            console.log('NOMADE Home snapshot refresh applied');
          } catch { console.error('NOMADE Home snapshot refresh refused'); }
        });
        setInterval(() => { void snapshotService.verify().then(ok => { if (!ok) console.error('NOMADE Home snapshot stopped serving'); }); }, 60000).unref();
      }
    }
    let proposer = null;
    if (proposeProfile) {
      await pool.query('SELECT id FROM aimh_vault_proposal_guard WHERE id=1');
      const policyText = await readFile(join(documentary.root, 'mcp-policy.json'), 'utf8'); // content is pinned by its SHA-256 just below
      if (createHash('sha256').update(policyText).digest('hex') !== documentary.policySha256) throw Error('Documentary policy changed');
      const policy = JSON.parse(policyText);
      const rootTree = policy.root_tree;
      const {validateNrpPolicy} = await import('./src/home-nrp-policy.mjs');
      const pinnedReceipts = validateNrpPolicy(policy.nrp).receipts;
      // Under refresh the proposer reads the SERVED generation (commit and tree), at every call; otherwise the pinned profile.
      proposer = buildHomeProposer({profile:proposeProfile, identity, authorization, introspection:{clientId:resourceClient, clientSecret:config.introspectionSecret},
        pool, encryptionKey:Buffer.from(config.encryptionKey, 'base64url'), repoDir:referenceRepo,
        current:snapshotService ? () => snapshotService.current() : () => ({commit:documentary.commit, rootTree, receipts:pinnedReceipts}),
        generationConsent:() => snapshotService ? snapshotService.consent() : documentary.consent,
        projectMap:() => (snapshotService ? snapshotService.documentary() : tools.documentary ?? uiProjection)?.projectMap, limitActor, agentMemory,
        memoryProposers: memoryClients.map(({clientId, proposer}) => ({...proposer, client: clientId, projectInit: true}))});
    }
    let admin = null;
    if (adminUi) {
      // Live source evaluated per request. Without snapshot refresh the served generation is the pinned profile.
      // Follows the generation actually served: after a controlled refresh or an automatic publication the API reads the NEW generation.
      const served = () => snapshotService ? snapshotService.documentary() : (tools.documentary ?? uiProjection);
      const source = {reader: () => served()?.reader ?? null, projectMap: () => served()?.projectMap ?? null, generation: () => ({commit: served()?.reader.commit ?? null})};
      // Same RP ID and TLS identity; the private origin carries the private port, so the console has its own passkey verifier.
      const adminPasskeys = makeOwnerPasskeys({pool, rpID: identity.rpID, origin: adminIdentity.origin});
      const configuredReaders = [cloud, claude, antigravity];
      const adminClients = [...clients.entries()].map(([clientId, c]) => ({clientId, agentId: c.id, scopes: memoryClients.some(item => item.clientId === clientId) ? homeMemoryAuthorizationScopes(config.sessionRefresh !== false, c.scopes) : homeReaderAuthorizationScopes(homeSessionRefresh, clientId),
        redirectUri: configuredReaders.find(x => x?.clientId === (memoryClients.find(item => item.clientId === clientId)?.readerId ?? clientId))?.redirectUri}));
      if (proposeProfile) {
        const cb = {chatgpt: cloud?.redirectUri, claude: claude?.redirectUri, antigravity: antigravity?.redirectUri};
        for (const p of proposeProfile.proposers) adminClients.push({clientId: p.client, agentId: p.agent, scopes: ['mcp:propose'], redirectUri: cb[p.who]});
      }
      admin = buildHomeAdmin({pool, identity: adminIdentity, acceptRequest: req => acceptsHomeConnectorRequest(req, adminIdentity), secondFactor, passkeys: adminPasskeys, adminTokenHash: adminUi.adminTokenHash, source,
        clients: adminClients, agentMemory, ownerTotpKey: config.ownerTotpKey, publicOrigin: identity.origin, encryptionKey: Buffer.from(config.encryptionKey, 'base64url')});
    }
    if (memoryClients.length) tools = composeHomeMemoryTools(tools, proposer.tools, memoryClients);
    const gateway = makeServer({hosts: new Set([identity.host]), origin: identity.origin, mode, vaultOnly: true,
      ...tools, resourceMetadata: oauth.metadata, limitActor});
    const mcp = gateway.listeners('request')[0];
    const auth = authorization.server.listeners('request')[0];
    const handlers = makeHomeHandlers({identity, adminIdentity, mcp, proposer, admin, auth, globalLimit});
    const server = createServer({cert, key, minVersion: 'TLSv1.2'}, handlers.publicHandler);
    server.requestTimeout = 15000;
    server.headersTimeout = 10000;
    server.maxHeadersCount = 50;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    let adminServer = null;
    if (admin) {
      adminServer = createServer({cert, key, minVersion: 'TLSv1.2'}, handlers.adminHandler);
      adminServer.requestTimeout = 15000;
      adminServer.headersTimeout = 10000;
      adminServer.maxHeadersCount = 50;
      await new Promise((resolve, reject) => {
        adminServer.once('error', reject);
        adminServer.listen(adminIdentity.port, '127.0.0.1', resolve);
      });
    }
    process.once('SIGTERM', () => {
      adminServer?.close(); adminServer?.closeAllConnections?.();
      server.close(() => {void pool.end();}); server.closeAllConnections?.();
    });
    console.log(documentary ? 'NOMADE Home documentary ready on loopback' : 'NOMADE Home connector preview ready on loopback');
  } catch (error) {
    await pool.end();
    throw error;
  }
}

start().catch(() => {
  console.error('NOMADE Home connector startup refused');
  process.exitCode = 1;
});
