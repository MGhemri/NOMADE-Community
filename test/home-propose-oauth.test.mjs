// Home proposals, wired for real on fictional data: real authorization server (SQLite stands in for MariaDB),
// real OAuth resources and Home policy, real proposal journal, verified Git tree, owner authorization registry.
import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {chmod, mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer, request} from 'node:http';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {createOidcAdapter, makeOidcCodec} from '../src/oidc-adapter.mjs';
import {makeAdminGrantRevoker} from '../src/admin-grant-status.mjs';
import {oauthGrantAuthority} from '../src/doc-grant-authority.mjs';
import {verifiedTreeReader} from '../src/doc-tree-provider.mjs';
import {antigravityDocumentaryReader, claudeDocumentaryReader, documentaryConfig, documentaryReader, homeConnectorMemory} from '../src/home-documentary-profile.mjs';
import {HOME_PROPOSER_AGENT, HOME_PROPOSER_CLIENT, homeProposeConfig} from '../src/home-propose-profile.mjs';
import {openHomeProposeGateway} from '../src/home-propose-gateway.mjs';
import {makeLocalAuthorization} from '../src/local-authorization.mjs';
import {createOAuthResource} from '../src/oauth-resource.mjs';
import {selectRoute} from '../src/http-routes.mjs';
import {PROPOSER_IDENTITIES} from '../src/doc-applier.mjs';
import {makeServer} from '../src/server.mjs';
import {homeConnectorIdentity} from '../src/home-connector-identity.mjs';
import {composeHomeMemoryTools} from '../src/home-memory-tools.mjs';
import {buildHomeProposer} from '../src/home-propose-wiring.mjs';
import {vaultSpecs} from '../src/approved-vault-memory.mjs';
import {proposalSpecs} from '../src/vault-proposals.mjs';
import {parseReportNote, buildProposal} from '../src/doc-report.mjs';

const sha = v => createHash('sha256').update(v).digest('hex');
const token = () => randomBytes(32).toString('base64url');
const home = 'https://nomade-documentary-fixture.invalid';
const host = new URL(home).host;
const readResource = home + '/vault/mcp', proposeResource = home + '/vault/propose/mcp';
const cloud = {clientId: 'nomade-home-chatgpt', redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect'};
const demoLocal = {clientId: 'fixture-local', redirectUri: 'http://127.0.0.1:18446/callback'};
const git = (dir, ...a) => execFileSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@invalid', '-C', dir, ...a], {encoding: 'utf8'}).trim();

function fixturePool(db) {
  db.exec(`CREATE TABLE aimh_oidc_store(kind TEXT,id_hash TEXT,ciphertext BLOB,grant_hash TEXT,uid_hash TEXT,user_code_hash TEXT,expires_at INTEGER,consumed_at INTEGER,PRIMARY KEY(kind,id_hash));
    CREATE TABLE aimh_oidc_revoked_grants(grant_hash TEXT PRIMARY KEY,revoked_at INTEGER);
    CREATE TABLE aimh_owner_attempts(scope TEXT PRIMARY KEY,window_id INTEGER,attempts INTEGER);
    CREATE TABLE aimh_vault_proposals(seq INTEGER PRIMARY KEY AUTOINCREMENT,proposal_id TEXT UNIQUE,author_agent TEXT,oauth_client_id TEXT,target_path TEXT,base_commit_sha TEXT,proposed_sha256 TEXT,fingerprint TEXT,idempotency_key TEXT,ciphertext BLOB,created_at TEXT DEFAULT CURRENT_TIMESTAMP,UNIQUE(author_agent,idempotency_key));
    CREATE TABLE aimh_vault_proposal_guard(id INTEGER PRIMARY KEY); INSERT INTO aimh_vault_proposal_guard VALUES(1);`);
  const query = async (sql, params = []) => {
    if (sql.startsWith('SELECT GET_LOCK(')) return [{acquired: 1}];
    if (sql.startsWith('SELECT RELEASE_LOCK(')) return [{released: 1}];
    sql = sql.replace(' FOR UPDATE', '');
    const [statement, dupe] = sql.split(' ON DUPLICATE KEY UPDATE ');
    if (dupe) sql = statement + (/\bVALUES\(/.test(dupe) ? ' ON CONFLICT DO UPDATE SET ' + dupe.replace(/VALUES\((\w+)\)/g, 'excluded.$1') : ' ON CONFLICT DO NOTHING');
    const handle = db.prepare(sql);
    return sql.startsWith('SELECT') ? handle.all(...params) : {affectedRows: handle.run(...params).changes};
  };
  const connection = {query, beginTransaction: async () => db.exec('BEGIN'), commit: async () => db.exec('COMMIT'), rollback: async () => db.exec('ROLLBACK'), release: async () => {}, destroy: () => {}};
  return {query, getConnection: async () => connection};
}

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'nomade-home-propose-'));
  const repo = join(root, 'ref'), snap = join(root, 'snap');
  await mkdir(repo); git(repo, 'init', '-q');
  const files = {'Private/Journal.md': '# Journal fictif\n', 'Private/Infrastructure.md': '# Infra fictive\n', '01_Inbox/AI_Proposals/existing-note.md': 'x\n'};
  for (const [p, t] of Object.entries(files)) { await mkdir(dirname(join(repo, p)), {recursive: true}); await writeFile(join(repo, p), t); }
  git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'ref');
  const commit = git(repo, 'rev-parse', 'HEAD'), rootTree = git(repo, 'rev-parse', 'HEAD^{tree}');
  await mkdir(join(snap, 'notes', 'Private'), {recursive: true, mode: 0o700}); await chmod(snap, 0o700);
  const served = 'Private/Journal.md', withheld = 'Private/Infrastructure.md', notes = [];
  for (const p of [served, withheld]) { await writeFile(join(snap, 'notes', p), files[p]); notes.push({path: p, sha256: sha(files[p]), bytes: Buffer.byteLength(files[p])}); }
  const cfg = {root: snap, commit, activation: 'b'.repeat(32)};
  for (const [key, name, data] of [['manifestSha256', 'manifest.json', {commit, notes}], ['projectMapSha256', 'project-map.json', {schema_version: 1, approved_commit: commit, projects: [{id: 'fixture', name: 'Recette', notes: [served, withheld]}]}],
    ['policySha256', 'mcp-policy.json', {approved_commit: commit, root_tree: rootTree, withheld_paths: [withheld]}]]) { const text = JSON.stringify(data); cfg[key] = sha(text); await writeFile(join(snap, name), text); }
  return {root, repo, cfg, commit, rootTree};
}

function client(server) {
  const cookies = new Map([['nomade_ui_language','fr']]);
  return (path, {body, type, bearer, accept} = {}) => new Promise((resolve, reject) => {
    const headers = {Host: host, Cookie: [...cookies].map(p => p.join('=')).join('; ')};
    if (body) Object.assign(headers, {'Content-Length': Buffer.byteLength(body), 'Content-Type': type ?? 'application/x-www-form-urlencoded'});
    if (path.startsWith('/interaction/')) headers.Origin = home;
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (type === 'application/json') headers.Accept = 'application/json, text/event-stream';
    if (accept) headers.Accept = accept;
    const req = request({host: '127.0.0.1', port: server.address().port, path, method: body ? 'POST' : 'GET', headers, agent: false, timeout: 5000}, res => {
      for (const raw of res.headers['set-cookie'] ?? []) { const [part] = raw.split(';'); const i = part.indexOf('='); cookies.set(part.slice(0, i), part.slice(i + 1)); }
      let text = ''; res.setEncoding('utf8'); res.on('data', c => text += c); res.on('error', reject);
      res.on('end', () => resolve({status: res.statusCode, location: res.headers.location, headers:res.headers, text}));
    });
    req.on('error', reject); req.end(body);
  });
}
const form = values => ({body: new URLSearchParams(values).toString()});
const next = r => { assert.equal(r.status, 303); return new URL(r.location, home).pathname + new URL(r.location, home).search; };
const csrf = html => /name="csrf" value="([a-f0-9]{64})"/.exec(html)?.[1];

const beginUrl = (c, verifier, resource, scope) => '/auth?' + new URLSearchParams({client_id: c.clientId, redirect_uri: c.redirectUri, response_type: 'code', state: token(), ...(scope === null ? {} : {scope}), resource, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url')});

async function authorize(send, owner, {c, resource, scope}) {
  const verifier = token();
  const begin = beginUrl(c, verifier, resource, scope);
  const login = next(await send(begin));
  const loginPage = await send(login);
  const second = await send(login, form({decision: 'allow', csrf: csrf(loginPage.text), credential: owner, otp: '123456'}));
  const consent = next(await send(next(second)));
  const page = await send(consent);
  const selected = await send(consent, form({decision: 'allow', csrf: csrf(page.text)}));
  const finished = await send(next(selected));
  assert.equal(finished.status, 303);
  const result = await send('/token', form({grant_type: 'authorization_code', client_id: c.clientId, redirect_uri: c.redirectUri, code: new URL(finished.location).searchParams.get('code'), code_verifier: verifier}));
  assert.equal(result.status, 200, result.text);
  const data = JSON.parse(result.text);
  return {access: data.access_token, refresh: data.refresh_token, banner: page.text};
}

const proposeArgs = (target, over = {}) => ({operation: 'create', target_path: target, base_commit_sha: over.base, proposed_content: 'Contenu fictif', rationale: 'Test', idempotency_key: over.key ?? 'idem-' + sha(target).slice(0, 12), ...over.rest});

test('Home proposals: separate client, audience, consent and catalogue; revocation and tree enforced at deposit', async t => {
  const w = await workspace();
  const db = new DatabaseSync(':memory:'), pool = fixturePool(db), owner = token();
  const query = pool.query;
  let failRefreshConsentRead = false;
  pool.query = async (sql, args) => {
    if (failRefreshConsentRead && args?.[0] === 'RefreshConsent') throw Error('Consent store temporarily unavailable');
    return query(sql, args);
  };
  const servers = [];
  t.after(async () => { for (const s of servers) await new Promise(r => s.close(r)); db.close(); await rm(w.root, {recursive: true, force: true}); });
  const documentary = documentaryConfig({documentary: w.cfg}, cloud);
  const propose = homeProposeConfig({propose: {enabled: true, store: 'mariadb', documentaryConsent: documentary.consent, policyVersion: 'p1', maxDrafts: 3}}, cloud, documentary);
  const {privateKey} = generateKeyPairSync('rsa', {modulusLength: 2048});
  const options = {pool, port: 443, ...demoLocal, scopes: ['mcp:read'], secure: true, acceptRequest: () => true, homeConnectorOrigin: home, homeChatGptClient: cloud,
    secondFactor: async otp => otp === '123456', ownerCredentialHash: sha(owner), encryptionKey: randomBytes(32), cookieKey: token(), csrfKey: randomBytes(32),
    jwks: {keys: [{...privateKey.export({format: 'jwk'}), use: 'sig', alg: 'RS256', kid: 'fixture'}]}, introspectionClientId: 'fixture-introspection', introspectionClientSecret: token()};

  const combined = {...cloud, clientId: cloud.clientId + '-memory'};
  let deposit = true;
  async function start({proposeConsent = propose.consent, withProposer = true, homeMemoryRefresh = true} = {}) {
    const auth = makeLocalAuthorization({...options, homeDocumentConsent: documentary.consent, homeMemoryRefresh, ui:true,
      ...(withProposer ? {homeProposeClient: {clientId: HOME_PROPOSER_CLIENT}, homeProposeConsent: proposeConsent,
        homeMemoryClients: [{clientId: combined.clientId, readerId: cloud.clientId, proposeId: HOME_PROPOSER_CLIENT}]} : {})});
    const clients = new Map([[cloud.clientId, {id: documentaryReader, scopes: ['mcp:read']}]]);
    if (withProposer) clients.set(combined.clientId, {id:documentaryReader, scopes:['mcp:read','mcp:propose']});
    const readerOauth = createOAuthResource({...options, issuer: auth.issuer, internalIntrospect: auth.introspect, account: 'owner', vaultResource: true,
      clients, homeConnectorOrigin:home, homeMemory:withProposer});
    const readTools = {memory: await homeConnectorMemory(documentary, [documentaryReader], {serviceOwnership:false}),toolSpecs:vaultSpecs,authenticateRequest:readerOauth.authenticate};
    const proposer = withProposer ? buildHomeProposer({profile: propose, identity: homeConnectorIdentity(home), authorization: auth, introspection: {clientId: options.introspectionClientId, clientSecret: options.introspectionClientSecret},
      pool, encryptionKey: options.encryptionKey, repoDir: w.repo, current: () => ({commit: w.commit, rootTree: w.rootTree}), generationConsent: () => documentary.consent,
      memoryProposers:[{...propose.proposers[0],client:combined.clientId}], agentMemory:{read:async()=>({agents:{chatgpt:{deposit,create:false}}})}}) : null;
    const tools = proposer ? composeHomeMemoryTools(readTools,proposer.tools,[{clientId:combined.clientId,proposer:propose.proposers[0]}]) : readTools;
    const reader = makeServer({hosts:new Set([host]),origin:home,vaultOnly:true,...tools,resourceMetadata:readerOauth.metadata});
    const server = createServer((req, res) => {
      req.socket.encrypted = true;
      if (req.url === '/vault/mcp') return reader.listeners('request')[0](req, res);
      if (proposer?.handles(req.url)) return proposer.handle(req, res);
      if (req.url !== '/token/introspection' && selectRoute(req.url) === 'authorization') return auth.server.listeners('request')[0](req, res);
      res.writeHead(404).end();
    });
    servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    return server;
  }
  const call = (send, path, bearer, name, args) => send(path, {type: 'application/json', bearer, body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name, arguments: args}})});
  const result = r => { const m = JSON.parse(r.text); return m.result ?? {isError: true, error: m.error}; };
  const rows = () => db.prepare('SELECT COUNT(*) AS n FROM aimh_vault_proposals').get().n;

  const server = await start();
  const reader = await authorize(client(server), owner, {c: cloud, resource: readResource, scope: 'openid mcp:read'});
  const proposer = await authorize(client(server), owner, {c: {clientId: HOME_PROPOSER_CLIENT, redirectUri: cloud.redirectUri}, resource: proposeResource, scope: 'openid mcp:propose'});
  assert.ok(proposer.banner.includes('Dépôt de brouillons') && !proposer.banner.includes('Mémoire documentaire réelle'), 'distinct consent text');
  assert.ok(proposer.banner.includes('publication automatique : le propriétaire examine et applique manuellement'), 'faithful manual review text when no runner');
  assert.ok(proposer.banner.includes('Consentement par génération'), 'identifies per-generation consent');
  assert.ok(reader.banner.includes('Mémoire documentaire réelle'));
  assert.ok(reader.banner.includes('Consentement par génération'));

  // Audiences and tokens never cross.
  const c = client(server), base = w.commit;
  assert.equal((await call(c, '/vault/propose/mcp', reader.access, 'vault_list_proposals', {})).status, 401);
  assert.equal((await call(c, '/vault/mcp', proposer.access, 'vault_bootstrap_memory', {})).status, 401);
  assert.equal((await call(c, '/vault/propose/mcp', null, 'vault_list_proposals', {})).status, 401);
  // The reader catalogue has no proposal tool; the proposer catalogue has nothing else.
  assert.equal(result(await call(c, '/vault/mcp', reader.access, 'vault_propose_note', proposeArgs('01_Inbox/AI_Proposals/zz-note-aa.md', {base}))).isError, true);
  for (const name of ['vault_read_note', 'vault_bootstrap_memory', 'vault_search']) assert.equal(result(await call(c, '/vault/propose/mcp', proposer.access, name, {})).isError, true);
  const listed = JSON.parse((await c('/vault/propose/mcp', {type: 'application/json', bearer: proposer.access, body: JSON.stringify({jsonrpc: '2.0', id: 2, method: 'tools/list', params: {}})})).text).result.tools.map(x => x.name).sort();
  assert.deepEqual(listed, Object.keys(proposalSpecs).sort());

  // Deposit: stored once (idempotent), bound to the Home proposer identity.
  const ok = result(await call(c, '/vault/propose/mcp', proposer.access, 'vault_propose_note', proposeArgs('01_Inbox/AI_Proposals/idea-note-aa.md', {base})));
  assert.ok(!ok.isError && ok.structuredContent.author_agent === HOME_PROPOSER_AGENT && ok.structuredContent.oauth_client_id === HOME_PROPOSER_CLIENT, JSON.stringify(ok));
  const again = result(await call(c, '/vault/propose/mcp', proposer.access, 'vault_propose_note', proposeArgs('01_Inbox/AI_Proposals/idea-note-aa.md', {base})));
  assert.equal(again.structuredContent.proposal_id, ok.structuredContent.proposal_id);
  assert.equal(rows(), 1);

  // Whole-tree collisions (served or not) are refused with one answer; a wrong base is refused.
  const refusal = [];
  for (const target of ['01_Inbox/AI_Proposals/existing-note.md']) { const r = result(await call(c, '/vault/propose/mcp', proposer.access, 'vault_propose_note', proposeArgs(target, {base}))); assert.equal(r.isError, true); refusal.push(JSON.stringify(r)); }
  assert.equal(result(await call(c, '/vault/propose/mcp', proposer.access, 'vault_propose_note', proposeArgs('01_Inbox/AI_Proposals/idea-note-bb.md', {base: 'e'.repeat(40)}))).isError, true);
  assert.equal(rows(), 1);

  // The combined client uses one audience and requires explicit proposal scope.
  const readOnly = await authorize(client(server), owner, {c:combined,resource:readResource,scope:'mcp:read'});
  const both = await authorize(client(server), owner, {c:combined,resource:readResource,scope:'mcp:read mcp:propose'});
  const list = await client(server)('/vault/mcp', {type:'application/json',bearer:both.access,
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})});
  const catalogue = JSON.parse(list.text).result.tools;
  const tool = name => catalogue.find(item=>item.name===name);
  assert.deepEqual(tool('vault_bootstrap_memory')._meta.securitySchemes,[{type:'oauth2',scopes:['mcp:read']}]);
  assert.equal(tool('vault_get_proposal').annotations.readOnlyHint,true);
  assert.deepEqual(tool('vault_submit_report')._meta.securitySchemes,[{type:'oauth2',scopes:['mcp:propose']}]);
  assert.equal(tool('vault_submit_report').annotations.readOnlyHint,false);
  for (const grant of [readOnly,both])
    assert.equal(result(await call(c,'/vault/mcp',grant.access,'vault_bootstrap_memory',{})).isError ?? false,false);
  const request = proposeArgs('01_Inbox/AI_Proposals/idea-note-cc.md',{base});
  assert.equal(result(await call(c,'/vault/mcp',readOnly.access,'vault_propose_note',request)).isError,true);
  assert.equal((await call(c,'/vault/propose/mcp',both.access,'vault_propose_note',request)).status,401);
  deposit = false;
  assert.equal(result(await call(c,'/vault/mcp',both.access,'vault_propose_note',request)).isError,true);
  deposit = true;
  const submitted = result(await call(c,'/vault/mcp',both.access,'vault_propose_note',request));
  assert.equal(submitted.structuredContent?.oauth_client_id,combined.clientId,JSON.stringify(submitted));

  // Quota from the profile (maxDrafts = 3).
  const report = {schema_version: 2, project_id: 'fixture', mission: 'plugin-recipe', revision: 1, at: '2026-12-02T20:00:00Z', source_ref: 'fictional test', summary: 'Report from the native tool', completed: ['Verified'], decisions: [{key:'transport', text:'MCP'}], blockers: [], next_actions: [], references: [], supersedes: []};
  const reportArgs = {report_json: JSON.stringify(report), base_commit_sha: base};
  deposit = false;
  assert.equal(result(await call(c, '/vault/mcp', both.access, 'vault_submit_report', reportArgs)).isError,true);
  assert.equal(rows(),2);
  deposit = true;
  const rejectedReport = result(await call(c, '/vault/propose/mcp', proposer.access, 'vault_submit_report', {...reportArgs, report_json: JSON.stringify({...report, author_agent:'spoof'})}));
  assert.equal(rejectedReport.isError, true);
  assert.equal(rows(), 2);
  const submittedReport = result(await call(c, '/vault/propose/mcp', proposer.access, 'vault_submit_report', reportArgs));
  assert.ok(!submittedReport.isError, JSON.stringify(submittedReport));
  const receipt = submittedReport.structuredContent;
  assert.equal(receipt.target_path, buildProposal(report,{agent:HOME_PROPOSER_AGENT,baseCommit:base}).target_path);
  const replayReport = result(await call(c, '/vault/propose/mcp', proposer.access, 'vault_submit_report', reportArgs));
  assert.equal(replayReport.structuredContent.proposal_id, receipt.proposal_id);
  const readBack = result(await call(c, '/vault/propose/mcp', proposer.access, 'vault_get_proposal', {proposal_id:receipt.proposal_id})).structuredContent.proposal;
  assert.deepEqual(parseReportNote(readBack.content), {report, agent:HOME_PROPOSER_AGENT});
  assert.equal(result(await call(c, '/vault/propose/mcp', proposer.access, 'vault_propose_note', proposeArgs('01_Inbox/AI_Proposals/idea-note-dd.md', {base}))).isError, true);
  assert.equal(rows(), 3);

  // Real OAuth revocation (RFC 7009 on the router), no manual registry: the grant dies, the deposit is refused, the reader is unaffected.
  const second = await authorize(client(server), owner, {c: {clientId: HOME_PROPOSER_CLIENT, redirectUri: cloud.redirectUri}, resource: proposeResource, scope: 'openid mcp:propose'});
  const revokeGrantOf = async bearer => {
    const codec = makeOidcCodec(options.encryptionKey), row = db.prepare('SELECT ciphertext FROM aimh_oidc_store WHERE kind=? AND id_hash=?').get('AccessToken', sha(bearer));
    const grantId = codec.decrypt('AccessToken', sha(bearer), row.ciphertext).grantId;
    await new (createOidcAdapter({pool, encryptionKey: options.encryptionKey, protectGrantRevocation: true}))('Grant').destroy(grantId);
  };
  const authority = oauthGrantAuthority({pool, consentNow: () => documentary.consent});
  assert.ok(!result(await call(c, '/vault/propose/mcp', second.access, 'vault_list_proposals', {})).isError, 'a second grant of the same client is independent');
  await revokeGrantOf(proposer.access); // the OAuth adapter's own Grant.destroy path (Home exposes no public revocation route)
  assert.equal((await call(c, '/vault/propose/mcp', proposer.access, 'vault_list_proposals', {})).status, 401, 'revoked grant is refused at deposit');
  assert.ok(!result(await call(c, '/vault/propose/mcp', second.access, 'vault_list_proposals', {})).isError, 'revoking one grant does not block the other authorized grant');
  assert.equal(result(await call(c, '/vault/mcp', reader.access, 'vault_bootstrap_memory', {})).isError ?? false, false);
  // The offline authority reads the same OAuth store: unknown proof or unreadable store fail closed.
  await assert.rejects(authority.isAgentActive(HOME_PROPOSER_AGENT, {grant_ref: undefined}), {code: 'AUTH_STATUS_UNKNOWN'});
  await assert.rejects(oauthGrantAuthority({pool: {query: async () => { throw Error('down'); }}}).isAgentActive(HOME_PROPOSER_AGENT, {grant_ref: 'a'.repeat(64)}), {code: 'AUTH_STATUS_UNKNOWN'});

  // Consent policy changed (new snapshot or new proposal policy): the old proposer grant stops working; reader grant is untouched.
  const reconsented = await start({proposeConsent: sha('another proposal policy')});
  assert.equal((await call(client(reconsented), '/vault/propose/mcp', proposer.access, 'vault_list_proposals', {})).status, 401);
  assert.equal((await call(client(reconsented), '/vault/mcp', reader.access, 'vault_bootstrap_memory', {})).status, 200);
  // Proposals switched off (no proposer client at all): nothing answers on the proposal route.
  const off = await start({withProposer: false});
  assert.equal((await call(client(off), '/vault/propose/mcp', proposer.access, 'vault_list_proposals', {})).status, 404);
  assert.equal((await call(client(off), '/vault/mcp', reader.access, 'vault_bootstrap_memory', {})).status, 200);

  assert.equal(proposer.refresh, undefined, 'a standalone proposer receives no refresh token');
  const offline = await authorize(client(server), owner, {c:combined,resource:readResource,scope:'mcp:read mcp:propose openid offline_access'});
  for (const grant of [readOnly, both, offline]) {
    assert.match(grant.banner, /Persistent session|Session persistante/);
    assert.equal(typeof grant.refresh, 'string');
  }
  const refresh = (target, value, scopes = {}, accept) => client(target)('/token', {...form({
    grant_type: 'refresh_token', client_id: combined.clientId, refresh_token: value, ...scopes
  }),accept});
  const disabled = await start({homeMemoryRefresh: false});
  const short = await authorize(client(disabled), owner, {c:combined,resource:readResource,scope:'mcp:read'});
  assert.equal(short.refresh, undefined);
  assert.equal((await refresh(disabled, both.refresh)).status, 400);
  assert.equal((await refresh(reconsented, both.refresh)).status, 400);

  const clock = Date.now();
  const day = 86400 * 1000;
  t.mock.timers.enable({apis: ['Date'], now: clock + 60 * day});
  const restarted = await start();
  const expired = await call(client(restarted), '/vault/mcp', both.access, 'vault_bootstrap_memory', {});
  assert.equal(expired.status,401);
  assert.match(expired.headers['www-authenticate'],/error="invalid_token"/);
  const escalation = await refresh(restarted, readOnly.refresh, {scope:'mcp:read mcp:propose'});
  assert.equal(escalation.status, 400);
  assert.equal(JSON.parse(escalation.text).error, 'invalid_scope');
  failRefreshConsentRead = true;
  const unavailable = await refresh(restarted, both.refresh, {resource:readResource}, 'text/html');
  assert.equal(unavailable.status,500);
  assert.equal(JSON.parse(unavailable.text).error,'server_error');
  failRefreshConsentRead = false;
  const renewed = await refresh(restarted, both.refresh, {resource:readResource});
  assert.equal(renewed.status, 200, renewed.text);
  const tokens = JSON.parse(renewed.text);
  assert.notEqual(tokens.refresh_token, both.refresh);
  assert.equal(result(await call(client(restarted), '/vault/mcp', tokens.access_token, 'vault_bootstrap_memory', {})).isError ?? false, false);
  assert.equal((await refresh(restarted, offline.refresh)).status, 200);

  t.mock.timers.setTime(clock + 120 * day);
  assert.equal((await refresh(restarted, readOnly.refresh)).status, 400, 'idle grant expired');
  const nextRenewal = await refresh(restarted, tokens.refresh_token);
  assert.equal(nextRenewal.status, 200, nextRenewal.text);
  const current = JSON.parse(nextRenewal.text);
  const revokeFromDashboard = makeAdminGrantRevoker({pool, encryptionKey:options.encryptionKey});
  assert.equal((await revokeFromDashboard(combined.clientId)).complete, true);
  assert.equal((await refresh(restarted, current.refresh_token)).status, 400);
  assert.equal((await call(client(restarted), '/vault/mcp', current.access_token, 'vault_bootstrap_memory', {})).status, 401);
});

test('Without ChatGPT, Antigravity defaults to mcp:propose, rejects foreign scopes, and describes conforming publication in consent', async t => {
  const w = await workspace();
  const db = new DatabaseSync(':memory:'), pool = fixturePool(db), owner = token();
  const servers = [];
  t.after(async () => { for (const s of servers) await new Promise(r => s.close(r)); db.close(); await rm(w.root, {recursive: true, force: true}); });
  const antigravity = {clientId: 'nomade-home-antigravity', redirectUri: 'https://antigravity.google/oauth-callback', activation: '2'.repeat(32)};
  const claude = {clientId: 'nomade-home-claude', redirectUri: 'https://claude.ai/api/mcp/auth_callback', activation: '1'.repeat(32)};
  const documentary = documentaryConfig({documentary: w.cfg}, null, claude, antigravity);
  const propose = homeProposeConfig({propose: {enabled: true, store: 'mariadb', documentaryConsent: documentary.consent, policyVersion: 'p1',
    maxDrafts: 5, identities: ['claude', 'antigravity'], projectInitIdentities: ['antigravity']}}, null, documentary, {claude, antigravity});
  const {privateKey} = generateKeyPairSync('rsa', {modulusLength: 2048});
  const introSecret = token();
  const options = {pool, port: 443, ...demoLocal, scopes: ['mcp:read'], secure: true, acceptRequest: () => true, homeConnectorOrigin: home, homeDocumentary: true,
    homeClaudeClient: claude, homeClaudeConsent: () => documentary.claudeConsent,
    homeAntigravityClient: antigravity, homeAntigravityConsent: () => documentary.antigravityConsent,
    homeProposeClients: propose.proposers.map(p => ({clientId: p.client, projectInit: p.projectInit, consent: () => propose.consentFor(documentary.consent, p.who)})),
    homeAutoPublish: true, homeDurable: true, homeFixture: true,
    ownerCredentialHash: sha(owner), encryptionKey: randomBytes(32), cookieKey: token(), csrfKey: randomBytes(32),
    jwks: {keys: [{...privateKey.export({format: 'jwk'}), kid: 'k1', use: 'sig', alg: 'RS256'}]},
    introspectionClientId: 'fixture-introspection', introspectionClientSecret: introSecret, secondFactor: () => true};
  const auth = makeLocalAuthorization(options);
  const memory = await homeConnectorMemory(documentary, [claudeDocumentaryReader, antigravityDocumentaryReader], {serviceOwnership: false});
  const oauth = createOAuthResource({issuer: auth.issuer, introspectionClientId: 'fixture-introspection', introspectionClientSecret: introSecret,
    clients: new Map([[claude.clientId, {id: claudeDocumentaryReader, scopes: ['mcp:read']}],
      [antigravity.clientId, {id: antigravityDocumentaryReader, scopes: ['mcp:read']}]]),
    account: 'owner', secure: true, vaultResource: true, internalIntrospect: auth.introspect, homeConnectorOrigin: home});
  const gateway = makeServer({hosts: new Set([host]), origin: home, mode: 'home-connector-preview', vaultOnly: true, memory, toolSpecs: vaultSpecs, authenticateRequest: oauth.authenticate, resourceMetadata: oauth.metadata});
  const mcp = gateway.listeners('request')[0];
  const proposerWired = buildHomeProposer({profile: propose, identity: homeConnectorIdentity(home), authorization: auth, introspection: {clientId: 'fixture-introspection', clientSecret: introSecret},
    pool, encryptionKey: options.encryptionKey, repoDir: w.repo, current: () => ({commit: w.commit, rootTree: w.rootTree}),
    projectMap: () => ({approved_commit: w.commit, projects: []}), generationConsent: () => documentary.consent});
  const server = createServer((req, res) => {
    req.socket.encrypted = true;
    if (new Set(['/vault/mcp', '/.well-known/oauth-protected-resource/vault/mcp']).has(req.url)) return mcp(req, res);
    if (proposerWired.handles(req.url)) return proposerWired.handle(req, res);
    if (req.url !== '/token/introspection' && selectRoute(req.url) === 'authorization') return auth.server.listeners('request')[0](req, res);
    res.writeHead(404).end();
  });
  servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');

  const c = client(server);
  const antiProposer = {clientId: 'nomade-home-antigravity-proposer', redirectUri: antigravity.redirectUri};
  const antiReader = {clientId: 'nomade-home-antigravity', redirectUri: antigravity.redirectUri};
  const claudeProposer = {clientId: 'nomade-home-claude-proposer', redirectUri: claude.redirectUri};
  const chatgptProposer = {clientId: HOME_PROPOSER_CLIENT, redirectUri: cloud.redirectUri};

  // 1. Antigravity proposal identity with scope omitted: defaults to mcp:propose
  const authedOmitted = await authorize(client(server), owner, {c: antiProposer, resource: proposeResource, scope: null});
  assert.ok(authedOmitted.banner.includes('Dépôt de brouillons'), 'banner includes proposal title');
  assert.ok(authedOmitted.banner.includes('Autoriser Antigravity'), 'banner names Antigravity');
  assert.ok(authedOmitted.banner.includes('rapports conformes sont appliqués et publiés automatiquement'), 'banner describes conforming report publication');
  assert.ok(authedOmitted.banner.includes('Aucun accès en lecture au coffre ni modification directe'), 'banner mentions no read and no direct write');
  assert.ok(authedOmitted.banner.includes('Consentement durable (périmètre approuvé)'), 'banner describes durable consent');
  assert.ok(authedOmitted.banner.includes('révocable à tout moment'), 'banner mentions revocability');
  assert.ok(authedOmitted.banner.includes('<li>mcp:propose</li>'), 'scope list displays mcp:propose');
  assert.ok(authedOmitted.access, 'valid access token issued');
  assert.match(authedOmitted.banner, /proposer la création de projets/);

  // 2. Antigravity proposal identity with explicit mcp:propose scope
  const authedExplicit = await authorize(client(server), owner, {c: antiProposer, resource: proposeResource, scope: 'mcp:propose'});
  assert.ok(authedExplicit.access, 'explicit scope works identically');

  // 3. Foreign / forbidden scopes on Antigravity proposer are strictly rejected with HTTP 403
  for (const forbidden of ['mcp:read', 'mcp:write', 'mcp:handoff', 'admin', 'mcp:read mcp:propose']) {
    const v = token();
    const reqPath = beginUrl(antiProposer, v, proposeResource, forbidden);
    const s = client(server);
    const resp = await s(reqPath);
    assert.equal(resp.status, 303);
    const interactionResp = await s(next(resp));
    assert.equal(interactionResp.status, 403, `forbidden scope ${forbidden} must be rejected with 403`);
    assert.ok(interactionResp.text.includes('Permissions refusées'));
  }

  // 4. Claude still needs its explicit scope; the unconfigured ChatGPT client is refused entirely.
  assert.equal((await c(beginUrl(chatgptProposer, token(), proposeResource, 'mcp:propose'))).status, 400);
  for (const otherProposer of [claudeProposer]) {
    const v = token();
    const reqPath = beginUrl(otherProposer, v, proposeResource, null);
    const s = client(server);
    const resp = await s(reqPath);
    assert.equal(resp.status, 303);
    const interactionResp = await s(next(resp));
    assert.equal(interactionResp.status, 403, `omitting scope on ${otherProposer.clientId} must be rejected with 403`);
    assert.ok(interactionResp.text.includes('Permissions refusées'));
  }

  // 5. Claude proposal identity with explicit scope mcp:propose shows faithful consent description naming Claude
  const claudeAuthed = await authorize(client(server), owner, {c: claudeProposer, resource: proposeResource, scope: 'mcp:propose'});
  assert.ok(claudeAuthed.banner.includes('Autoriser Claude'), 'names Claude');
  assert.ok(claudeAuthed.banner.includes('rapports conformes sont appliqués et publiés automatiquement'), 'faithfully describes publication');
  assert.ok(claudeAuthed.banner.includes('Consentement durable (périmètre approuvé)'), 'durable consent on Claude');

  // 6. Antigravity reader identity with scope omitted continues to default to mcp:read
  const readerAuthed = await authorize(client(server), owner, {c: antiReader, resource: readResource, scope: null});
  assert.ok(readerAuthed.banner.includes('Mémoire documentaire de test (fixtures)'), 'test fixture banner when homeFixture is true');
  assert.ok(readerAuthed.banner.includes('Autoriser Antigravity à lire les notes approuvées'));
  assert.ok(readerAuthed.banner.includes('Consentement durable (périmètre approuvé)'), 'durable consent on reader');
  assert.ok(readerAuthed.banner.includes('<li>mcp:read</li>'));
  assert.ok(readerAuthed.access);

  // 7. Audience and token isolation
  const call = (send, path, bearer, name, args) => send(path, {type: 'application/json', bearer, body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name, arguments: args}})});
  const create = {project_id: 'project-fixture', name: 'Fictional project', objective: 'Validate the first prototype.',
    base_commit_sha: w.commit, idempotency_key: 'fixture-project-creation'};
  const forbiddenCreation = await call(c, '/vault/propose/mcp', claudeAuthed.access, 'project_init', create);
  assert.equal(JSON.parse(JSON.parse(forbiddenCreation.text).result.content[0].text).status, 403);
  const permittedCreation = await call(c, '/vault/propose/mcp', authedOmitted.access, 'project_init', create);
  const proposed = JSON.parse(JSON.parse(permittedCreation.text).result.content[0].text);
  assert.equal(proposed.status, 'draft');
  const replay = await call(c, '/vault/propose/mcp', authedOmitted.access, 'project_init', create);
  assert.equal(JSON.parse(JSON.parse(replay.text).result.content[0].text).proposal_id, proposed.proposal_id);
  // Proposer token on /vault/mcp -> 401
  assert.equal((await call(c, '/vault/mcp', authedOmitted.access, 'vault_bootstrap_memory', {})).status, 401);
  // Reader token on /vault/propose/mcp -> 401
  assert.equal((await call(c, '/vault/propose/mcp', readerAuthed.access, 'vault_list_proposals', {})).status, 401);

  // Recreate the consent record format shipped before client IDs were persisted.
  const legacyReaders = [
    [await authorize(client(server), owner, {c: claude, resource: readResource, scope: 'openid mcp:read'}), documentary.claudeConsent],
    [readerAuthed, documentary.antigravityConsent],
  ];
  const Adapter = createOidcAdapter({pool, encryptionKey: options.encryptionKey, protectGrantRevocation: true});
  const consents = new Adapter('HomeDocumentConsent');
  const accessTokens = new Adapter('AccessToken');
  for (const [reader, policy] of legacyReaders) {
    const {grantId} = await accessTokens.find(reader.access);
    await consents.upsert(grantId, {grantId, policy}, 3600);
    const response = await call(c, '/vault/mcp', reader.access, 'vault_bootstrap_memory', {mode: 'project_map'});
    assert.equal(response.status, 200);
    assert.ok(JSON.parse(response.text).result?.content?.length);
    assert.notEqual(JSON.parse(response.text).result.isError, true);
    assert.equal((await call(c, '/vault/propose/mcp', reader.access, 'vault_list_proposals', {})).status, 401);
  }
  const {grantId: readerGrant} = await accessTokens.find(readerAuthed.access);
  await consents.upsert(readerGrant, {grantId: readerGrant, policy: documentary.claudeConsent}, 3600);
  assert.equal((await call(c, '/vault/mcp', readerAuthed.access, 'vault_bootstrap_memory', {})).status, 401);
  await consents.upsert(readerGrant, {grantId: readerGrant, clientId: claude.clientId, policy: documentary.antigravityConsent}, 3600);
  assert.equal((await call(c, '/vault/mcp', readerAuthed.access, 'vault_bootstrap_memory', {})).status, 401);
  await consents.upsert(readerGrant, {grantId: readerGrant, policy: documentary.antigravityConsent}, 3600);
  await new Adapter('Grant').destroy(readerGrant);
  assert.equal((await call(c, '/vault/mcp', readerAuthed.access, 'vault_bootstrap_memory', {})).status, 401);
  const {grantId: proposerGrant} = await accessTokens.find(authedOmitted.access);
  const proposerConsent = await consents.find(proposerGrant);
  await consents.upsert(proposerGrant, {grantId: proposerGrant, policy: proposerConsent.policy}, 3600);
  assert.equal((await call(c, '/vault/propose/mcp', authedOmitted.access, 'vault_list_proposals', {})).status, 401);

  // 8. Effective mode verification: standalone deployment (no runner, per-generation strict, real vault)
  const strictOptions = {...options, homeAutoPublish: false, homeDurable: false, homeFixture: false};
  const strictAuth = makeLocalAuthorization(strictOptions);
  const strictServer = createServer((req, res) => {
    req.socket.encrypted = true;
    if (selectRoute(req.url) === 'authorization') return strictAuth.server.listeners('request')[0](req, res);
    res.writeHead(404).end();
  });
  servers.push(strictServer); strictServer.listen(0, '127.0.0.1'); await once(strictServer, 'listening');
  const strictProposer = await authorize(client(strictServer), owner, {c: antiProposer, resource: proposeResource, scope: null});
  assert.ok(strictProposer.banner.includes('publication automatique : le propriétaire examine et applique manuellement'), 'manual review when no runner');
  assert.ok(strictProposer.banner.includes('Consentement par génération'), 'per-generation consent');
  const strictReader = await authorize(client(strictServer), owner, {c: antiReader, resource: readResource, scope: null});
  assert.ok(strictReader.banner.includes('Mémoire documentaire réelle'), 'real documentary memory when homeFixture is false');
  assert.ok(strictReader.banner.includes('Consentement par génération'), 'per-generation consent on reader');

  // 9. ARM64 recipe verification:
  //    - assessment()?.durable dynamically controls durable text and can fall back to strict
  //    - reload capability separated from explicit autoPublish configuration (default manual)
  //    - fixture indication works when fixture flag is true / false without writing to vault
  let currentAssessment = {durable: true, reasons: []};
  let fixtureActive = true;
  let autoPublishActive = false; // reload capable, but automated timer not verified
  const dynamicOptions = {
    ...options,
    homeAutoPublish: () => autoPublishActive,
    homeDurable: () => Boolean(currentAssessment?.durable),
    homeFixture: () => fixtureActive
  };
  const dynamicAuth = makeLocalAuthorization(dynamicOptions);
  const dynamicServer = createServer((req, res) => {
    req.socket.encrypted = true;
    if (selectRoute(req.url) === 'authorization') return dynamicAuth.server.listeners('request')[0](req, res);
    res.writeHead(404).end();
  });
  servers.push(dynamicServer); dynamicServer.listen(0, '127.0.0.1'); await once(dynamicServer, 'listening');

  // a) Durable generation with fixture active and default manual publishing
  const dyn1 = await authorize(client(dynamicServer), owner, {c: antiProposer, resource: proposeResource, scope: null});
  assert.ok(dyn1.banner.includes('Consentement durable (périmètre approuvé)'), 'durable text when assessment is durable');
  assert.ok(dyn1.banner.includes('publication automatique : le propriétaire examine et applique manuellement'), 'defaults to manual review when autoPublish is not explicitly configured');
  const dynReader1 = await authorize(client(dynamicServer), owner, {c: antiReader, resource: readResource, scope: null});
  assert.ok(dynReader1.banner.includes('Mémoire documentaire de test (fixtures)'), 'fixture text when fixture is active');

  // b) Assessment falls back to strict (out of perimeter)
  currentAssessment = {durable: false, reasons: ['outside_approved_perimeter']};
  const dyn2 = await authorize(client(dynamicServer), owner, {c: antiProposer, resource: proposeResource, scope: null});
  assert.ok(dyn2.banner.includes('Consentement par génération'), 'dynamically falls back to strict when assessment is false');

  // c) Real vault (fixtureActive = false) and explicit autoPublish with timer verified
  fixtureActive = false;
  autoPublishActive = true;
  const dynReader2 = await authorize(client(dynamicServer), owner, {c: antiReader, resource: readResource, scope: null});
  assert.ok(dynReader2.banner.includes('Mémoire documentaire réelle'), 'real vault text when not a fixture');
  const dyn3 = await authorize(client(dynamicServer), owner, {c: antiProposer, resource: proposeResource, scope: null});
  assert.ok(dyn3.banner.includes('rapports conformes sont appliqués et publiés automatiquement'), 'automatic publication when autoPublish timer is verified');
});
