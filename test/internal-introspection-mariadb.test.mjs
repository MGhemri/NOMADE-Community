import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, randomBytes, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import mariadb from 'mariadb';
import { makeOwnerFactor, totpAt } from '../src/owner-factor.mjs';
import { homeConnectorIdentity } from '../src/home-connector-identity.mjs';
import { makeHomeHandlers } from '../src/home-listeners.mjs';
import { makeLocalAuthorization } from '../src/local-authorization.mjs';
import { createOAuthResource } from '../src/oauth-resource.mjs';
import { makeServer } from '../src/server.mjs';
import { createOidcAdapter } from '../src/oidc-adapter.mjs';

const urlRaw = process.env.MARIADB_TEST_URL;
const hash = s => createHash('sha256').update(s).digest('hex');
const sha256b64u = s => createHash('sha256').update(s).digest('base64url');
const tok = () => randomBytes(32).toString('base64url');

function poolConfigFromUrl(raw) {
  const u = new URL(raw);
  return {
    host: u.hostname,
    port: Number(u.port || 3306),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: u.pathname.replace(/^\//, ''),
    connectionLimit: 8,
    multipleStatements: true
  };
}

function rawReq(port, { method = 'GET', path = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function mergeCookies(jar, h) {
  for (const c of (h['set-cookie'] || [])) {
    const [pair] = c.split(';');
    const idx = pair.indexOf('=');
    if (idx > 0) {
      const k = pair.slice(0, idx).trim(), v = pair.slice(idx + 1).trim();
      if (!v || /Max-Age=0/i.test(c)) jar.delete(k); else jar.set(k, v);
    }
  }
}
const cookieHdr = jar => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

test('Home internal OAuth introspection on MariaDB (no self-HTTP, destroyed/expired grant, concurrent revoke, outage)', { skip: !urlRaw }, async () => {
  const cfg = poolConfigFromUrl(urlRaw);
  const setup = mariadb.createPool(cfg);
  try {
    for (const file of ['004-oidc-store.sql', '005-admin-console.sql', '006-owner-factor.sql','007-oidc-revoked-grants.sql','010-owner-auth.sql']) {
      await setup.query(readFileSync(new URL(`../db/${file}`, import.meta.url), 'utf8'));
    }
    await setup.query('DELETE FROM aimh_admin_sessions; DELETE FROM aimh_admin_login_limit; DELETE FROM aimh_owner_attempts; DELETE FROM aimh_oidc_store; UPDATE aimh_owner_factor SET last_step=0 WHERE id=1;');
  } finally {
    await setup.end();
  }

  const pool = mariadb.createPool({ ...cfg, multipleStatements: false });
  const ownerCred = tok();
  const totpSecret = randomBytes(32);
  const identity = homeConnectorIdentity('https://introspection.example.invalid');
  const clientId = 'nomade-home-chatgpt';
  const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const introId = 'intro-parity-resource';
  const introSecret = tok();
  const { privateKey: rsa1 } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwks = { keys: [{ ...rsa1.export({ format: 'jwk' }), use: 'sig', alg: 'RS256', kid: 'ip-1' }] };

  // Hard guard: ANY outgoing fetch call fails the test (proves zero HTTPS self-call!)
  const forbidFetch = async url => { throw Error('Forbidden outgoing HTTP call: ' + url); };
  const encryptionKey = randomBytes(32);
  const Adapter = createOidcAdapter({pool, encryptionKey, protectGrantRevocation: true});

  const auth = makeLocalAuthorization({pool, port: 443, clientId: 'test-local',
    redirectUri: 'http://127.0.0.1:18997/callback', scopes: ['mcp:read'], secure: true,
    acceptRequest: () => true, ownerCredentialHash: hash(ownerCred),
    encryptionKey, cookieKey: tok(), csrfKey: randomBytes(32), jwks,
    introspectionClientId: introId, introspectionClientSecret: introSecret, secondFactor: makeOwnerFactor({pool, secret: totpSecret}),
    homeConnectorOrigin: identity.origin, homeChatGptClient: {clientId, redirectUri}, homeDocumentConsent: 'a'.repeat(64)});
  const oauth = createOAuthResource({issuer: auth.issuer, homeConnectorOrigin: identity.origin, secure: true, vaultResource: true,
    introspectionClientId: introId, introspectionClientSecret: introSecret, account: 'owner', fetchImpl: forbidFetch,
    internalIntrospect: auth.introspect, clients: new Map([[clientId, {id: 'nomade-chatgpt-reader', scopes: ['mcp:read']}]])});
  const gateway = makeServer({hosts: new Set([identity.host]), origin: identity.origin, vaultOnly: true,
    authenticateRequest: oauth.authenticate, resourceMetadata: oauth.metadata});
  const handlers = makeHomeHandlers({identity, mcp: gateway.listeners('request')[0],
    auth: auth.server.listeners('request')[0], globalLimit: {take: () => 0}});
  const server = http.createServer((req, res) => {
    req.socket.encrypted = true;
    req.socket.servername = identity.rpID;
    handlers.publicHandler(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const hostHeaders = { Host: identity.host };
  const introBasic = 'Basic ' + Buffer.from(`${introId}:${introSecret}`).toString('base64');

  async function issueRealToken(stepOffset) {
    const jar = new Map();
    const verifier = tok();
    const step = Math.floor(Date.now() / 30000) + stepOffset;
    const authQ = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid mcp:read',
      resource: identity.resource,
      code_challenge: sha256b64u(verifier),
      code_challenge_method: 'S256',
      state: 'st' + stepOffset
    }).toString();

    const rStart = await rawReq(port, { path: '/auth?' + authQ, headers: hostHeaders });
    mergeCookies(jar, rStart.headers);
    const loginPath = rStart.headers.location;
    const loginCsrf = (await rawReq(port, { path: loginPath, headers: { ...hostHeaders, Cookie: cookieHdr(jar) } })).text.match(/name="csrf" value="([a-f0-9]{64})"/)[1];
    const rLogin = await rawReq(port, { method: 'POST', path: loginPath, headers: { ...hostHeaders, Origin: identity.origin, Cookie: cookieHdr(jar), 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf: loginCsrf, credential: ownerCred, otp: totpAt(totpSecret, step), decision: 'allow' }).toString() });
    assert.equal(rLogin.status, 303);
    mergeCookies(jar, rLogin.headers);
    const rRes1 = await rawReq(port, { path: new URL(rLogin.headers.location).pathname, headers: { ...hostHeaders, Cookie: cookieHdr(jar) } });
    mergeCookies(jar, rRes1.headers);
    const consentPath = rRes1.headers.location;
    const consentCsrf = (await rawReq(port, { path: consentPath, headers: { ...hostHeaders, Cookie: cookieHdr(jar) } })).text.match(/name="csrf" value="([a-f0-9]{64})"/)[1];
    const rCons = await rawReq(port, { method: 'POST', path: consentPath, headers: { ...hostHeaders, Origin: identity.origin, Cookie: cookieHdr(jar), 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf: consentCsrf, credential: ownerCred, decision: 'allow' }).toString() });
    assert.equal(rCons.status, 303);
    mergeCookies(jar, rCons.headers);
    const rCb = await rawReq(port, { path: new URL(rCons.headers.location).pathname, headers: { ...hostHeaders, Cookie: cookieHdr(jar) } });
    const code = new URL(rCb.headers.location).searchParams.get('code');
    const rTok = await rawReq(port, { method: 'POST', path: '/token', headers: { ...hostHeaders, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirectUri, code_verifier: verifier, resource: identity.resource }).toString() });
    assert.equal(rTok.status, 200);
    return JSON.parse(rTok.text).access_token;
  }

  const callMcp = t => rawReq(port, { method: 'POST', path: '/vault/mcp', headers: { ...hostHeaders, Authorization: 'Bearer ' + t, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
  const introspect = token => auth.introspect({authorization: introBasic, token});

  try {
    // The owner codes below use steps -1, 0, +1 around the current 30 s window and the server
    // accepts ±1 step: start well inside a window so no code crosses a boundary between its
    // computation and its check (a boundary crossing returned 401 intermittently).
    const left = 30000 - (Date.now() % 30000);
    if (left < 10000) await new Promise(resolve => setTimeout(resolve, left + 250));
    // 1. Active token: MCP and the in-process introspector agree; the public listener hides introspection
    const t1 = await issueRealToken(-1);
    const h1 = await introspect(t1);
    assert.equal((await rawReq(port, {method: 'POST', path: '/token/introspection', headers: hostHeaders})).status, 404);
    assert.equal(h1.active, true);
    assert.equal(h1.aud, identity.resource);
    assert.equal(h1.scope, 'mcp:read');
    assert.equal((await callMcp(t1)).status, 200);

    // 2. Destroy Grant row directly in MariaDB -> BOTH internal (MCP -> 401) and direct introspection -> active: false
    await pool.query("DELETE FROM aimh_oidc_store WHERE kind='Grant'");
    assert.equal((await introspect(t1)).active, false);
    assert.equal((await callMcp(t1)).status, 401);

    // 3. Issue token 2 -> expire Grant in MariaDB -> BOTH inactive / 401
    const t2 = await issueRealToken(0);
    assert.equal((await callMcp(t2)).status, 200);
    await pool.query("UPDATE aimh_oidc_store SET expires_at=1 WHERE kind='Grant'");
    assert.equal((await introspect(t2)).active, false);
    assert.equal((await callMcp(t2)).status, 401);

    // 4. Issue token 3 -> concurrent revocation + MCP calls -> no crash, subsequent MCP strictly 401
    await pool.query('DELETE FROM aimh_admin_login_limit');await pool.query('DELETE FROM aimh_owner_attempts');
    const t3 = await issueRealToken(1);
    assert.equal((await callMcp(t3)).status, 200);
    const active = await introspect(t3);
    const [, ...raceMcp] = await Promise.all([
      Adapter.revokeFamilyByGrantRef(active.grant_ref),
      callMcp(t3),
      callMcp(t3)
    ]);
    assert.ok(raceMcp.every(r => [200, 401].includes(r.status)));
    assert.equal((await introspect(t3)).active, false);
    assert.equal((await callMcp(t3)).status, 401);

    // 5. MariaDB outage -> internal introspection fails closed with HTTP 503
    await pool.end();
    assert.equal((await callMcp(t3)).status, 503);
  } finally {
    server.closeIdleConnections?.();
    await new Promise(resolve => server.close(resolve));
    await pool.end().catch(() => {});
  }
});
