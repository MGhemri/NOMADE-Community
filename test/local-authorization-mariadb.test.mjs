import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import mariadb from 'mariadb';
import { makeLocalAuthorization } from '../src/local-authorization.mjs';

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
    connectionLimit: 6,
    multipleStatements: true
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

function mergeCookies(jar, res) {
  const list = res.headers.getSetCookie?.() || [];
  for (const c of list) {
    const [pair] = c.split(';');
    const idx = pair.indexOf('=');
    if (idx > 0) {
      const name = pair.slice(0, idx).trim();
      const val = pair.slice(idx + 1).trim();
      if (!val || /Max-Age=0/i.test(c)) jar.delete(name);
      else jar.set(name, val);
    }
  }
}

function cookieHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function extractCsrf(html) {
  const m = html.match(/name="csrf" value="([a-f0-9]{64})"/);
  assert.ok(m, 'Expected CSRF token in interaction HTML');
  return m[1];
}

test('LocalAuthorization E2E against real MariaDB 10.11 (login, CSRF, deny, consent, PKCE S256, introspection, revocation, scope isolation)', { skip: !urlRaw }, async () => {
  const cfg = poolConfigFromUrl(urlRaw);
  const setup = mariadb.createPool(cfg);
  try {
    for (const file of ['001-demo-state.sql', '002-sandbox-operations.sql', '003-cas-operations.sql', '004-oidc-store.sql', '005-admin-console.sql', '010-owner-auth.sql']) {
      await setup.query(readFileSync(new URL(`../db/${file}`, import.meta.url), 'utf8'));
    }
    await setup.query('DELETE FROM aimh_admin_login_limit; DELETE FROM aimh_owner_attempts; DELETE FROM aimh_oidc_store;');
  } finally {
    await setup.end();
  }

  const pool = mariadb.createPool({ ...cfg, multipleStatements: false });
  const port = await freePort();
  const cbPort = await freePort();
  const ownerCred = tok();
  const wrongCred = tok();
  const clientId = 'sandbox-reader-client';
  const redirectUri = `http://127.0.0.1:${cbPort}/callback`;
  const introId = 'sandbox-introspector';
  const introSecret = tok();
  const resource = 'https://synthetic.invalid/mcp';
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwks = { keys: [{ ...privateKey.export({ format: 'jwk' }), use: 'sig', alg: 'RS256', kid: 'k1' }] };

  const auth = makeLocalAuthorization({
    pool,
    port,
    clientId,
    redirectUri,
    scopes: ['mcp:read'],
    ownerCredentialHash: hash(ownerCred),
    encryptionKey: randomBytes(32),
    cookieKey: tok(),
    csrfKey: randomBytes(32),
    jwks,
    introspectionClientId: introId,
    introspectionClientSecret: introSecret
  });
  await auth.listen();

  try {
    const startAuth = async (scope = 'openid mcp:read') => {
      const verifier = tok();
      const challenge = sha256b64u(verifier);
      const state = randomBytes(12).toString('base64url');
      const u = new URL(auth.issuer + '/auth');
      u.searchParams.set('client_id', clientId);
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('scope', scope);
      u.searchParams.set('resource', resource);
      u.searchParams.set('code_challenge', challenge);
      u.searchParams.set('code_challenge_method', 'S256');
      u.searchParams.set('state', state);
      return { url: u.toString(), verifier, state };
    };

    // 1. Start authorization -> redirects to /interaction/<uid> (Login)
    const jar = new Map();
    const a1 = await startAuth();
    const r1 = await fetch(a1.url, { redirect: 'manual' });
    assert.equal(r1.status, 303);
    mergeCookies(jar, r1);
    const loginPath = r1.headers.get('location');
    assert.match(loginPath, /^\/interaction\/[A-Za-z0-9_-]+$/);

    // 2. GET /interaction/<uid> displays Login with CSP allowing exact callback origin, no auto-consent
    const rLoginGet = await fetch(auth.issuer + loginPath, { headers: { Cookie: cookieHeader(jar) } });
    assert.equal(rLoginGet.status, 200);
    assert.match(rLoginGet.headers.get('content-security-policy'), new RegExp(`form-action 'self' http://127\\.0\\.0\\.1:${cbPort}`));
    const loginHtml = await rLoginGet.text();
    assert.match(loginHtml, /Connexion propriétaire/);
    const loginCsrf = extractCsrf(loginHtml);

    // 3. Wrong Origin & bad CSRF rejected (403)
    const rBadOrigin = await fetch(auth.issuer + loginPath, {
      method: 'POST',
      headers: { Cookie: cookieHeader(jar), Origin: 'https://evil.invalid', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: loginCsrf, credential: ownerCred, decision: 'allow' })
    });
    assert.equal(rBadOrigin.status, 403);

    const rBadCsrf = await fetch(auth.issuer + loginPath, {
      method: 'POST',
      headers: { Cookie: cookieHeader(jar), Origin: auth.issuer, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: '0'.repeat(64), credential: ownerCred, decision: 'allow' })
    });
    assert.equal(rBadCsrf.status, 403);

    // 4. Invalid credential -> 401
    const rWrongCred = await fetch(auth.issuer + loginPath, {
      method: 'POST',
      headers: { Cookie: cookieHeader(jar), Origin: auth.issuer, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: loginCsrf, credential: wrongCred, decision: 'allow' })
    });
    assert.equal(rWrongCred.status, 401);

    // 5. Valid login -> 303 /auth/<uid> -> 303 /interaction/<consentUid> (NO auto-consent)
    const rLoginOk = await fetch(auth.issuer + loginPath, {
      method: 'POST',
      redirect: 'manual',
      headers: { Cookie: cookieHeader(jar), Origin: auth.issuer, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: loginCsrf, credential: ownerCred, decision: 'allow' })
    });
    assert.equal(rLoginOk.status, 303);
    mergeCookies(jar, rLoginOk);
    const rResume1 = await fetch(rLoginOk.headers.get('location'), { redirect: 'manual', headers: { Cookie: cookieHeader(jar) } });
    assert.equal(rResume1.status, 303);
    mergeCookies(jar, rResume1);
    const consentPath1 = rResume1.headers.get('location');
    assert.match(consentPath1, /^\/interaction\/[A-Za-z0-9_-]+$/);

    const rConsentGet1 = await fetch(auth.issuer + consentPath1, { headers: { Cookie: cookieHeader(jar) } });
    assert.equal(rConsentGet1.status, 200);
    const consentHtml1 = await rConsentGet1.text();
    assert.match(consentHtml1, /Autoriser un agent/);
    const consentCsrf1 = extractCsrf(consentHtml1);

    // 6. Explicit Deny -> redirects to callback?error=access_denied
    const rDeny = await fetch(auth.issuer + consentPath1, {
      method: 'POST',
      redirect: 'manual',
      headers: { Cookie: cookieHeader(jar), Origin: auth.issuer, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: consentCsrf1, credential: '', decision: 'deny' })
    });
    assert.equal(rDeny.status, 303);
    mergeCookies(jar, rDeny);
    const rDenyCb = await fetch(rDeny.headers.get('location'), { redirect: 'manual', headers: { Cookie: cookieHeader(jar) } });
    assert.equal(rDenyCb.status, 303);
    const denyLoc = new URL(rDenyCb.headers.get('location'));
    assert.equal(denyLoc.origin, `http://127.0.0.1:${cbPort}`);
    assert.equal(denyLoc.searchParams.get('error'), 'access_denied');

    // 7. Excessive scope (mcp:write on mcp:read-only client) rejected
    const aExcess = await startAuth('openid mcp:read mcp:write');
    const rExcess = await fetch(aExcess.url, { redirect: 'manual', headers: { Cookie: cookieHeader(jar) } });
    mergeCookies(jar, rExcess);
    const excessLoc = rExcess.headers.get('location');
    if (excessLoc.startsWith('/interaction/')) {
      const rExcessGet = await fetch(auth.issuer + excessLoc, { headers: { Cookie: cookieHeader(jar) } });
      assert.equal(rExcessGet.status, 403);
    } else {
      assert.equal(new URL(excessLoc).searchParams.get('error'), 'invalid_scope');
    }

    // 8. Second valid flow -> still prompts for explicit consent -> Allow -> PKCE S256 token
    const a2 = await startAuth('openid mcp:read');
    const r2 = await fetch(a2.url, { redirect: 'manual', headers: { Cookie: cookieHeader(jar) } });
    assert.equal(r2.status, 303);
    mergeCookies(jar, r2);
    const consentPath2 = r2.headers.get('location');
    assert.match(consentPath2, /^\/interaction\/[A-Za-z0-9_-]+$/);

    const consentHtml2 = await (await fetch(auth.issuer + consentPath2, { headers: { Cookie: cookieHeader(jar) } })).text();
    assert.match(consentHtml2, /Autoriser un agent/);
    const consentCsrf2 = extractCsrf(consentHtml2);

    const rAllow = await fetch(auth.issuer + consentPath2, {
      method: 'POST',
      redirect: 'manual',
      headers: { Cookie: cookieHeader(jar), Origin: auth.issuer, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: consentCsrf2, credential: ownerCred, decision: 'allow' })
    });
    assert.equal(rAllow.status, 303);
    mergeCookies(jar, rAllow);
    const rCodeCb = await fetch(rAllow.headers.get('location'), { redirect: 'manual', headers: { Cookie: cookieHeader(jar) } });
    assert.equal(rCodeCb.status, 303);
    const cbUrl = new URL(rCodeCb.headers.get('location'));
    const code = cbUrl.searchParams.get('code');
    assert.ok(code && code.length >= 20);

    // Wrong PKCE verifier rejected
    const rBadPkce = await fetch(auth.issuer + '/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirectUri, code_verifier: tok(), resource })
    });
    assert.equal(rBadPkce.status, 400);

    // Valid PKCE exchange -> 43-char opaque access token
    const rTok = await fetch(auth.issuer + '/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirectUri, code_verifier: a2.verifier, resource })
    });
    assert.equal(rTok.status, 200);
    const tokJson = await rTok.json();
    assert.match(tokJson.access_token, /^[A-Za-z0-9_-]{43}$/);

    // 9. Distinct introspection client -> active: true; public client cannot introspect
    const basic = Buffer.from(`${introId}:${introSecret}`).toString('base64');
    const rIntro = await fetch(auth.issuer + '/token/introspection', {
      method: 'POST',
      headers: { Authorization: 'Basic ' + basic, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: tokJson.access_token })
    });
    assert.equal(rIntro.status, 200);
    const intro = await rIntro.json();
    assert.equal(intro.active, true);
    assert.equal(intro.scope, 'mcp:read');
    assert.equal(intro.aud, resource);

    const rPublicIntro = await fetch(auth.issuer + '/token/introspection', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, token: tokJson.access_token })
    });
    assert.equal(rPublicIntro.status, 200);
    assert.deepEqual(await rPublicIntro.json(), { active: false });

    // 10. Explicit revocation by owning client -> immediate active: false
    const rRevoke = await fetch(auth.issuer + '/token/revocation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, token: tokJson.access_token })
    });
    assert.equal(rRevoke.status, 200);

    const rIntroAfter = await fetch(auth.issuer + '/token/introspection', {
      method: 'POST',
      headers: { Authorization: 'Basic ' + basic, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: tokJson.access_token })
    });
    assert.equal((await rIntroAfter.json()).active, false);

    // 11. Code replay rejected (RFC 6749 §4.1.2)
    const rReplay = await fetch(auth.issuer + '/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirectUri, code_verifier: a2.verifier, resource })
    });
    assert.equal(rReplay.status, 400);
  } finally {
    await new Promise(resolve => {
      auth.server.close(resolve);
      auth.server.closeIdleConnections?.();
    });
    await pool.end();
  }
});
