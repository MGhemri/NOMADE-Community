// PR-07 (D8, AUD-35): transparent OAuth sessions for Home readers, opt-in per client and bounded,
// on the real MariaDB storage (family lock, durable tombstones). Covers: no refresh without
// opt-in, persistent consent shown, renewal beyond the 900 s access token, rotation, replay and
// concurrent use (no usable descendant), restart, owner revocation, generation change and policy
// change (fail closed), proposers and unknown readers refused. Fictional data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {createServer, request} from 'node:http';
import mariadb from 'mariadb';
import {makeLocalAuthorization} from '../src/local-authorization.mjs';
import {createOidcAdapter} from '../src/oidc-adapter.mjs';
import {makeAdminGrantStatus,makeAdminGrantRevoker} from '../src/admin-grant-status.mjs';
import {matchesHomeRefreshConsent} from '../src/refresh-policy.mjs';
import {HOME_SESSION_DEFAULT, parseHomeSessionRefresh} from '../src/home-session-refresh.mjs';
import {selectRoute} from '../src/http-routes.mjs';

const url = process.env.MARIADB_TEST_URL;
const sha = v => createHash('sha256').update(v).digest('hex');
const token = () => randomBytes(32).toString('base64url');
const home = 'https://nomade-session-fixture.invalid', host = new URL(home).host, resource = home + '/vault/mcp';
const cloud = {clientId: 'nomade-home-chatgpt', redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect'};
const claude = {clientId: 'nomade-home-claude', redirectUri: 'https://claude.ai/api/mcp/auth_callback', activation: 'e'.repeat(32)};
const DB_FILES = ['004-oidc-store.sql', '006-owner-factor.sql', '007-oidc-revoked-grants.sql', '010-owner-auth.sql'];

test('Home session refresh configuration: per reader, bounded, never for proposers', () => {
  const readers = {chatgpt: cloud, claude, antigravity: null};
  assert.equal(parseHomeSessionRefresh(undefined, readers), undefined);
  assert.equal(parseHomeSessionRefresh(false, readers), undefined);
  assert.deepEqual(parseHomeSessionRefresh({chatgpt: HOME_SESSION_DEFAULT}, readers), {[cloud.clientId]: {...HOME_SESSION_DEFAULT, requireOfflineAccess: true}});
  for (const bad of [true, [], {}, {antigravity: HOME_SESSION_DEFAULT}, {chatgpt_proposer: HOME_SESSION_DEFAULT}, {chatgpt: {chainSeconds: 86400}},
    {chatgpt: {chainSeconds: 3600, idleSeconds: 86400}}, {chatgpt: {chainSeconds: 31 * 86400, idleSeconds: 86400}}, {chatgpt: {...HOME_SESSION_DEFAULT, allowHubRelay: true}}]) {
    assert.throws(() => parseHomeSessionRefresh(bad, readers), JSON.stringify(bad));
  }
  const proof = {issuer: home, consentedAt: 2_000_000_000};
  assert.equal(matchesHomeRefreshConsent(proof, {issuer: home, chainSeconds: 86400}, proof.consentedAt + 10), true);
  assert.equal(matchesHomeRefreshConsent(proof, {issuer: 'https://other.invalid', chainSeconds: 86400}, proof.consentedAt + 10), false);
  assert.equal(matchesHomeRefreshConsent(proof, {issuer: home, chainSeconds: 86400}, proof.consentedAt + 86400), false, 'absolute chain');
  assert.equal(matchesHomeRefreshConsent({...proof, consentedAt: '2000000000'}, {issuer: home, chainSeconds: 86400}, proof.consentedAt + 10), false);
});

test('Home transparent sessions on MariaDB: rotation, replay, concurrency, restart, revocation, generation and policy change', {skip: !url && 'needs MARIADB_TEST_URL', timeout: 120000}, async t => {
  const u = new URL(url);
  const pool = mariadb.createPool({host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: u.pathname.slice(1), connectionLimit: 6, timezone: 'Z'});
  const servers = [];
  t.after(async () => { for (const s of servers) { s.closeAllConnections?.(); await new Promise(r => s.close(r)); } await pool.end(); });
  for (const f of DB_FILES) {
    const sql = (await readFile(new URL('../db/' + f, import.meta.url), 'utf8')).replace(/^--.*$/gm, '');
    for (const stmt of sql.split(';').map(s => s.trim()).filter(Boolean)) await pool.query(stmt);
  }
  for (const table of ['aimh_oidc_store', 'aimh_oidc_revoked_grants', 'aimh_owner_attempts']) await pool.query('DELETE FROM ' + table);

  const owner = token(), encryptionKey = randomBytes(32), cookieKey = token(), csrfKey = randomBytes(32), introspectionSecret = token();
  const {privateKey} = generateKeyPairSync('rsa', {modulusLength: 2048});
  const consentA = sha('generation-a'), consentB = sha('generation-b'), claudeConsent = sha('claude-a');
  const base = {pool, port: 443, clientId: 'fixture-local', redirectUri: 'http://127.0.0.1:18446/callback', scopes: ['mcp:read'], secure: true, acceptRequest: () => true,
    homeConnectorOrigin: home, homeChatGptClient: cloud, homeClaudeClient: claude, secondFactor: async otp => otp === '123456', ownerCredentialHash: sha(owner),
    encryptionKey, cookieKey, csrfKey, jwks: {keys: [{...privateKey.export({format: 'jwk'}), use: 'sig', alg: 'RS256', kid: 'fixture'}]},
    introspectionClientId: 'fixture-introspection', introspectionClientSecret: introspectionSecret};
  const basic = 'Basic ' + Buffer.from('fixture-introspection:' + introspectionSecret).toString('base64');

  async function start({consent = consentA, refresh = {[cloud.clientId]: {...HOME_SESSION_DEFAULT}}} = {}) {
    const auth = makeLocalAuthorization({...base, homeDocumentConsent: consent, homeClaudeConsent: claudeConsent, ...(refresh ? {homeSessionRefresh: refresh} : {})});
    const server = createServer((req, res) => {
      req.socket.encrypted = true;
      if (selectRoute(req.url) === 'authorization') return auth.server.listeners('request')[0](req, res);
      res.writeHead(404).end();
    });
    servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const cookies = new Map();
    const send = (path, {body} = {}) => new Promise((resolve, reject) => {
      const headers = {Host: host, Cookie: [...cookies].map(p => p.join('=')).join('; ')};
      if (body) Object.assign(headers, {'Content-Length': Buffer.byteLength(body), 'Content-Type': 'application/x-www-form-urlencoded'});
      if (path.startsWith('/interaction/')) headers.Origin = home;
      const req = request({host: '127.0.0.1', port: server.address().port, path, method: body ? 'POST' : 'GET', headers, agent: false, timeout: 8000}, res => {
        for (const raw of res.headers['set-cookie'] ?? []) { const [part] = raw.split(';'); const i = part.indexOf('='); cookies.set(part.slice(0, i), part.slice(i + 1)); }
        let text = ''; res.setEncoding('utf8'); res.on('data', c => text += c); res.on('error', reject);
        res.on('end', () => resolve({status: res.statusCode, location: res.headers.location, text}));
      });
      req.on('error', reject); req.on('timeout', () => req.destroy(Error('timeout'))); req.end(body);
    });
    const active = async at => (await auth.introspect({authorization: basic, token: at})).active === true;
    const refreshWith = async (rt, client = cloud) => {
      const r = await send('/token', {body: new URLSearchParams({grant_type: 'refresh_token', client_id: client.clientId, refresh_token: rt}).toString()});
      return {status: r.status, data: JSON.parse(r.text)};
    };
    return {auth, send, active, refreshWith};
  }

  const form = v => ({body: new URLSearchParams(v).toString()});
  const next = r => { assert.equal(r.status, 303, r.text?.slice(0, 200)); const l = new URL(r.location, home); return l.pathname + l.search; };
  const csrfOf = html => /name="csrf" value="([a-f0-9]{64})"/.exec(html)?.[1];
  async function authorize({send}, {client = cloud, scope = 'openid mcp:read offline_access', expectPersistent = true} = {}) {
    await pool.query('DELETE FROM aimh_owner_attempts');
    const verifier = token();
    const q = new URLSearchParams({client_id: client.clientId, redirect_uri: client.redirectUri, response_type: 'code', state: token(), scope, resource,
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url')});
    // Follow the owner interactions (sign-in when needed, then consent) until the client redirect.
    let location = next(await send('/auth?' + q)), sawPersistent = null, steps = 0;
    while (location.startsWith('/interaction/')) {
      assert.ok(++steps <= 2, 'one sign-in at most, then one consent');
      const page = await send(location);
      const login = page.text.includes('<h1>Connexion propriétaire</h1>');
      if (!login) sawPersistent = page.text.includes('Session persistante');
      const fields = {decision: 'allow', csrf: csrfOf(page.text)};
      if (page.text.includes('name="credential"')) fields.credential = owner;
      if (login) fields.otp = '123456';
      const resumed = await send(next(await send(location, form(fields))));
      assert.equal(resumed.status, 303, resumed.text.slice(0, 200));
      location = resumed.location.startsWith('/') ? resumed.location : new URL(resumed.location).href;
    }
    assert.equal(sawPersistent, expectPersistent, 'persistent session shown at consent only when it is granted');
    const done = {location};
    const redirect = new URL(done.location);
    const r = await send('/token', form({grant_type: 'authorization_code', client_id: client.clientId, redirect_uri: client.redirectUri,
      code: redirect.searchParams.get('code'), code_verifier: verifier, resource}));
    assert.equal(r.status, 200, r.text);
    const data = JSON.parse(r.text);
    assert.equal(data.expires_in, 900, 'access tokens stay short');
    return data;
  }
  const expireAccessTokens = () => pool.query("UPDATE aimh_oidc_store SET expires_at=1 WHERE kind='AccessToken'");

  // 1. Opted-in reader: persistent consent, renewal after the access token expired, rotation.
  let s = await start();
  const first = await authorize(s);
  assert.equal(typeof first.refresh_token, 'string');
  assert.equal(await s.active(first.access_token), true);
  await expireAccessTokens();
  assert.equal(await s.active(first.access_token), false);
  const r1 = await s.refreshWith(first.refresh_token);
  assert.equal(r1.status, 200, JSON.stringify(r1.data));
  assert.ok(r1.data.refresh_token && r1.data.refresh_token !== first.refresh_token, 'rotation');
  assert.equal(r1.data.expires_in, 900);
  assert.equal(await s.active(r1.data.access_token), true);
  // A new persistent consent in the same browser session starts its own family, never extends one.
  const grantRef = async at => (await s.auth.introspect({authorization: basic, token: at})).grant_ref;
  const again = await authorize(s);
  assert.notEqual(await grantRef(again.access_token), await grantRef(r1.data.access_token));

  // 2. Restart: a new authorization server on the same storage keeps the session.
  s = await start();
  const r2 = await s.refreshWith(r1.data.refresh_token);
  assert.equal(r2.status, 200, JSON.stringify(r2.data));
  assert.equal(await s.active(r2.data.access_token), true);

  // 3. Replay of a consumed refresh token revokes the whole family, durably.
  const replay = await s.refreshWith(r1.data.refresh_token);
  assert.equal(replay.status, 400); assert.equal(replay.data.error, 'invalid_grant');
  assert.equal(await s.active(r2.data.access_token), false, 'descendant access token dead');
  assert.equal((await s.refreshWith(r2.data.refresh_token)).status, 400, 'descendant refresh token dead');
  s = await start();
  assert.equal((await s.refreshWith(r2.data.refresh_token)).status, 400, 'tombstone survives a restart');

  // 4. Concurrent use of one refresh token: never two usable descendants.
  const race = await authorize(s);
  const results = await Promise.all([s.refreshWith(race.refresh_token), s.refreshWith(race.refresh_token), s.refreshWith(race.refresh_token)]);
  const winners = results.filter(r => r.status === 200);
  assert.ok(winners.length <= 1, 'at most one renewal');
  let usable = 0;
  for (const w of winners) if (await s.active(w.data.access_token) && (await s.refreshWith(w.data.refresh_token)).status === 200) usable++;
  assert.equal(usable, 0, 'a raced family is revoked: no usable descendant');

  // 5. Owner revocation (nomade-owner-grants path): immediate and durable.
  const revoked = await authorize(s);
  const ref = (await s.auth.introspect({authorization: basic, token: revoked.access_token})).grant_ref;
  const Adapter = createOidcAdapter({pool, encryptionKey, protectGrantRevocation: true});
  await Adapter.revokeFamilyByGrantRef(ref);
  assert.equal(await s.active(revoked.access_token), false);
  assert.equal((await s.refreshWith(revoked.refresh_token)).status, 400);

  // 6. New documentary generation without durable consent: the session ends (fail closed).
  const gen = await authorize(s);
  s = await start({consent: consentB});
  assert.equal((await s.refreshWith(gen.refresh_token)).status, 400);

  // 7. Policy change (other bounds): previous proofs no longer match.
  s = await start();
  const pol = await authorize(s);
  s = await start({refresh: {[cloud.clientId]: {chainSeconds: 7 * 86400, idleSeconds: 86400}}});
  assert.equal((await s.refreshWith(pol.refresh_token)).status, 400);

  // 8. Disabled (no opt-in): no refresh token, and earlier refresh tokens stop working.
  s = await start();
  const before = await authorize(s);
  s = await start({refresh: null});
  assert.equal((await s.refreshWith(before.refresh_token)).status, 400);
  const plain = await authorize(s, {scope: 'openid mcp:read', expectPersistent: false});
  assert.equal(plain.refresh_token, undefined);

  // 9. A reader that did not opt in never gets one, even when another reader did.
  s = await start();
  const claudeToken = await authorize(s, {client: claude, scope: 'openid mcp:read', expectPersistent: false});
  assert.equal(claudeToken.refresh_token, undefined);

  // Owner console revocation shares the durable storage lock; another reader survives.
  const ownerStatus=makeAdminGrantStatus({pool,encryptionKey});
  const ownerRevoke=makeAdminGrantRevoker({pool,encryptionKey});
  const separateCloud=await authorize(s);
  assert.ok((await ownerStatus([cloud.clientId,claude.clientId])).get(claude.clientId)>0);
  const result=await ownerRevoke(claude.clientId);
  assert.ok(result.complete&&result.revoked>0);
  assert.equal((await ownerStatus([claude.clientId])).get(claude.clientId),0);
  assert.equal(await s.active(claudeToken.access_token),false);
  assert.equal(await s.active(separateCloud.access_token),true);
  const cloudRevoked=await ownerRevoke(cloud.clientId);
  assert.ok(cloudRevoked.complete&&cloudRevoked.revoked>0);
  s=await start();
  assert.equal(await s.active(separateCloud.access_token),false);
  assert.equal((await s.refreshWith(separateCloud.refresh_token)).status,400);

  // 10. Proposer and unknown clients cannot opt in.
  assert.throws(() => makeLocalAuthorization({...base, homeDocumentConsent: consentA, homeClaudeConsent: claudeConsent,
    homeProposeClients: [{clientId: 'nomade-home-chatgpt-proposer', consent: sha('propose')}],
    homeSessionRefresh: {'nomade-home-chatgpt-proposer': {...HOME_SESSION_DEFAULT}}}), /only for Home readers/);
  assert.throws(() => makeLocalAuthorization({...base, homeDocumentConsent: consentA, homeClaudeConsent: claudeConsent, homeSessionRefresh: {'other-client': {...HOME_SESSION_DEFAULT}}}), /only for Home readers/);
});
