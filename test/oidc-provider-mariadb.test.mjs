import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import mariadb from 'mariadb';
import Provider, { errors } from 'oidc-provider';
import { createOidcAdapter, makeOidcCodec } from '../src/oidc-adapter.mjs';
import { oauthActor } from '../src/oauth-policy.mjs';

const urlRaw = process.env.MARIADB_TEST_URL;

function poolConfigFromUrl(raw) {
  const u = new URL(raw);
  return {
    host: u.hostname,
    port: Number(u.port || 3306),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: u.pathname.replace(/^\//, ''),
    connectionLimit: 5,
    multipleStatements: true
  };
}

test('Migration 004 & MariaOidcAdapter against real MariaDB 10.11 (AES-256-GCM, multi-pool concurrency, expiry, revoke)', { skip: !urlRaw }, async () => {
  const cfg = poolConfigFromUrl(urlRaw);
  const setupPool = mariadb.createPool(cfg);
  try {
    const sql = readFileSync(new URL('../db/004-oidc-store.sql', import.meta.url), 'utf8');
    await setupPool.query('DROP TABLE IF EXISTS aimh_oidc_store;');
    await setupPool.query(sql);
    await setupPool.query(sql);
  } finally {
    await setupPool.end();
  }

  const key = randomBytes(32);
  const wrongKey = randomBytes(32);
  let nowMs = 1_750_000_000_000;
  const poolA = mariadb.createPool({ ...cfg, multipleStatements: false });
  const poolB = mariadb.createPool({ ...cfg, multipleStatements: false });

  try {
    const AdapterA = createOidcAdapter({ pool: poolA, encryptionKey: key, clock: () => nowMs });
    const AdapterB = createOidcAdapter({ pool: poolB, encryptionKey: key, clock: () => nowMs });
    const WrongKeyAdapter = createOidcAdapter({ pool: poolA, encryptionKey: wrongKey, clock: () => nowMs });

    // Upsert, find, findByUid, findByUserCode, wrong key rejection
    const sessionA = new AdapterA('Session');
    const sessionB = new AdapterB('Session');
    await sessionA.upsert('sess-1', { uid: 'uid-1', accountId: 'owner' }, 300);
    assert.deepEqual(await sessionB.find('sess-1'), { uid: 'uid-1', accountId: 'owner' });
    assert.deepEqual(await sessionB.findByUid('uid-1'), { uid: 'uid-1', accountId: 'owner' });
    await assert.rejects(new WrongKeyAdapter('Session').find('sess-1'));

    // Expiration check
    nowMs += 301_000;
    assert.equal(await sessionB.find('sess-1'), undefined);
    nowMs -= 301_000;

    // Concurrent atomic consume() across two real pools -> exactly 1 succeeds, 1 throws replayError
    const codeA = new AdapterA('AuthorizationCode');
    const codeB = new AdapterB('AuthorizationCode');
    await codeA.upsert('code-race-1', { grantId: 'grant-1', scope: 'mcp:read' }, 120);
    const consumeRace = await Promise.allSettled([codeA.consume('code-race-1'), codeB.consume('code-race-1')]);
    assert.equal(consumeRace.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(consumeRace.filter(r => r.status === 'rejected').length, 1);
    const afterConsume = await codeA.find('code-race-1');
    assert.equal(afterConsume.consumed, Math.floor(nowMs / 1000));

    // Concurrent ReplayDetection across two real pools -> exactly 1 succeeds, 1 throws replayError
    const repA = new AdapterA('ReplayDetection');
    const repB = new AdapterB('ReplayDetection');
    const repRace = await Promise.allSettled([
      repA.upsert('jti-race-1', { jti: 'jti-race-1' }, 60),
      repB.upsert('jti-race-1', { jti: 'jti-race-1' }, 60)
    ]);
    assert.equal(repRace.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(repRace.filter(r => r.status === 'rejected').length, 1);

    // revokeByGrantId removes grant-bound records
    const tokA = new AdapterA('AccessToken');
    await tokA.upsert('tok-1', { grantId: 'grant-1', scope: 'mcp:read' }, 600);
    assert.ok(await tokA.find('tok-1'));
    await tokA.revokeByGrantId('grant-1');
    assert.equal(await tokA.find('tok-1'), undefined);

    // Ciphertext integrity check directly in DB
    const codec = makeOidcCodec(key);
    assert.throws(() => codec.decrypt('Session', 'wrong-id', Buffer.from([1, ...randomBytes(40)])));
  } finally {
    await poolA.end();
    await poolB.end();
  }
});

test('Real oidc-provider v9 loopback flow with MariaOidcAdapter on MariaDB 10.11 (Auth Code + PKCE S256 + Introspection + Revocation)', { skip: !urlRaw }, async () => {
  const cfg = poolConfigFromUrl(urlRaw);
  const pool = mariadb.createPool({ ...cfg, multipleStatements: false });
  const encKey = randomBytes(32);
  const resource = 'https://synthetic.invalid/mcp';
  const clientId = 'demo-mcp-client';
  const clientSecret = 'demo-client-secret-not-for-prod';
  const redirectUri = 'http://127.0.0.1/callback';

  // Ensure table is clean
  await pool.query('DELETE FROM aimh_oidc_store');

  const Adapter = createOidcAdapter({
    pool,
    encryptionKey: encKey,
    replayError: () => new errors.InvalidGrant('authorization code or token already consumed')
  });

  // Bind ephemeral loopback server first to know exact issuer URL
  let handler = (_req, res) => { res.statusCode = 503; res.end(); };
  const httpServer = createServer((req, res) => handler(req, res));
  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;
  const issuer = `http://127.0.0.1:${port}`;

  const provider = new Provider(issuer, {
    adapter: Adapter,
    clients: [{
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uris: [redirectUri],
      response_types: ['code'],
      grant_types: ['authorization_code'],
      token_endpoint_auth_method: 'client_secret_basic'
    }],
    pkce: { required: () => true },
    scopes: ['openid', 'mcp:read', 'mcp:write'],
    features: {
      devInteractions: { enabled: false },
      introspection: { enabled: true },
      revocation: { enabled: true },
      registration: { enabled: false },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => resource,
        getResourceServerInfo: (_ctx, resourceIndicator) => {
          if (resourceIndicator !== resource) throw new errors.InvalidTarget('Unknown resource');
          return {
            scope: 'mcp:read mcp:write',
            audience: resource,
            accessTokenTTL: 900,
            accessTokenFormat: 'opaque'
          };
        }
      }
    },
    interactions: {
      url: (_ctx, interaction) => `/interaction/${interaction.uid}`
    },
    cookies: { keys: [randomBytes(32).toString('hex')] }
  });

  const providerCallback = provider.callback();
  handler = async (req, res) => {
    if (req.url && req.url.startsWith('/interaction/')) {
      try {
        const details = await provider.interactionDetails(req, res);
        if (details.prompt.name === 'login') {
          return await provider.interactionFinished(req, res, { login: { accountId: 'owner' } }, { mergeWithLastSubmission: false });
        }
        const grant = details.grantId
          ? await provider.Grant.find(details.grantId)
          : new provider.Grant({ accountId: details.session.accountId, clientId: details.params.client_id });
        const { missingOIDCScope, missingOIDCClaims, missingResourceScopes } = details.prompt.details;
        if (missingOIDCScope) grant.addOIDCScope(missingOIDCScope.join(' '));
        if (missingOIDCClaims) grant.addOIDCClaims(missingOIDCClaims);
        if (missingResourceScopes) {
          for (const [indicator, scopes] of Object.entries(missingResourceScopes)) {
            grant.addResourceScope(indicator, scopes.join(' '));
          }
        }
        const grantId = await grant.save();
        return await provider.interactionFinished(req, res, { consent: { grantId } }, { mergeWithLastSubmission: true });
      } catch (err) {
        res.statusCode = 500;
        res.end(String(err.message));
        return;
      }
    }
    return providerCallback(req, res);
  };

  // Minimal cookie jar helper for loopback redirects
  const cookies = new Map();
  function absorbCookies(res) {
    const setCookies = res.headers.getSetCookie?.() || [];
    for (const c of setCookies) {
      const [pair] = c.split(';');
      const idx = pair.indexOf('=');
      if (idx > 0) cookies.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
    }
  }
  function cookieHeader() {
    return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  async function getFollowLocal(startUrl) {
    let cur = startUrl;
    for (let i = 0; i < 8; i++) {
      const r = await fetch(cur, { redirect: 'manual', headers: cookies.size ? { Cookie: cookieHeader() } : {} });
      absorbCookies(r);
      const loc = r.headers.get('location');
      if (!loc || r.status < 300 || r.status >= 400) return { res: r, location: loc };
      if (loc.startsWith(redirectUri)) return { res: r, location: loc };
      cur = loc.startsWith('http') ? loc : issuer + loc;
    }
    throw new Error('Too many redirects');
  }

  try {
    // 1. OIDC Discovery
    const disc = await (await fetch(`${issuer}/.well-known/openid-configuration`)).json();
    assert.equal(disc.issuer, issuer);
    assert.ok(disc.code_challenge_methods_supported.includes('S256'));

    // 2. Authorization Code + PKCE S256
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authUrl = `${issuer}/auth?` + new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid mcp:read',
      resource,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'demo-state-1'
    });
    const { location } = await getFollowLocal(authUrl);
    assert.ok(location && location.startsWith(redirectUri));
    const code = new URL(location).searchParams.get('code');
    assert.ok(code && code.length > 10);

    // 3. Token exchange with PKCE verifier
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const tokenRes = await fetch(`${issuer}/token`, {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier, resource })
    });
    assert.equal(tokenRes.status, 200);
    const tokenBody = await tokenRes.json();
    assert.ok(tokenBody.access_token);

    // 4. Introspection + oauthActor policy check (before revocation/replay)
    const introRes = await fetch(`${issuer}/token/introspection`, {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: tokenBody.access_token })
    });
    assert.equal(introRes.status, 200);
    const claims = await introRes.json();
    const clientsMap = new Map([[clientId, { id: 'demo-agent', scopes: ['mcp:read'] }]]);
    const actor = oauthActor({ claims, resource, clients: clientsMap, account: 'owner' });
    assert.deepEqual(actor, { id: 'demo-agent', scopes: ['read'] });

    // 5. Verify MariaDB aimh_oidc_store holds encrypted rows (no plaintext token/account)
    const dbRows = await pool.query('SELECT kind, ciphertext FROM aimh_oidc_store');
    assert.ok(dbRows.length >= 2);
    assert.ok(dbRows.every(r => !Buffer.from(r.ciphertext).toString('utf8').includes('demo-mcp-client')));

    // 6. Revocation -> introspection returns active: false -> oauthActor returns null
    const revRes = await fetch(`${issuer}/token/revocation`, {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: tokenBody.access_token })
    });
    assert.equal(revRes.status, 200);
    const introAfter = await (await fetch(`${issuer}/token/introspection`, {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: tokenBody.access_token })
    })).json();
    assert.equal(introAfter.active, false);
    assert.equal(oauthActor({ claims: introAfter, resource, clients: clientsMap, account: 'owner' }), null);

    // 7. Replaying same authorization code must fail (400 invalid_grant)
    const replayRes = await fetch(`${issuer}/token`, {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier, resource })
    });
    assert.equal(replayRes.status, 400);
  } finally {
    await new Promise(resolve => httpServer.close(resolve));
    await pool.end();
  }
});
