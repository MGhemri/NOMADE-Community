import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import mariadb from 'mariadb';
import { makeLocalAdminConsole } from '../src/local-admin-console.mjs';

const urlRaw = process.env.MARIADB_TEST_URL;
const hash = s => createHash('sha256').update(s).digest('hex');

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

test('Migration 005 & LocalAdminConsole against real MariaDB 10.11 (login, rotation, expiry, logout CSRF, 429 multi-pool, origin, DB outage)', { skip: !urlRaw }, async () => {
  const cfg = poolConfigFromUrl(urlRaw);
  const setupPool = mariadb.createPool(cfg);
  try {
    for (const file of ['001-demo-state.sql', '002-sandbox-operations.sql', '003-cas-operations.sql', '004-oidc-store.sql', '005-admin-console.sql', '010-owner-auth.sql']) {
      const sql = readFileSync(new URL(`../db/${file}`, import.meta.url), 'utf8');
      await setupPool.query(sql);
      // Idempotency
      await setupPool.query(sql);
    }
    await setupPool.query('DELETE FROM aimh_admin_sessions; DELETE FROM aimh_admin_login_limit; DELETE FROM aimh_owner_attempts; DELETE FROM aimh_agent_tokens; DELETE FROM aimh_cas_operations; DELETE FROM aimh_oidc_store;');
    await setupPool.query(
      "INSERT INTO aimh_agent_tokens(token_hash,agent_id,scopes_json,expires_at) VALUES (?,?,?,DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1 HOUR))",
      [hash(randomBytes(32).toString('base64url')), 'synthetic_agent', JSON.stringify(['read'])]
    );
  } finally {
    await setupPool.end();
  }

  const ownerCred = randomBytes(32).toString('base64url');
  const wrongCred = randomBytes(32).toString('base64url');
  const poolA = mariadb.createPool({ ...cfg, multipleStatements: false });
  const poolB = mariadb.createPool({ ...cfg, multipleStatements: false });
  let nowMs = 1_750_000_000_000;

  const portA = 18795;
  const portB = 18796;
  const consoleA = makeLocalAdminConsole({ pool: poolA, adminTokenHash: hash(ownerCred), port: portA, clock: () => nowMs });
  const consoleB = makeLocalAdminConsole({ pool: poolB, adminTokenHash: hash(ownerCred), port: portB, clock: () => nowMs });
  await consoleA.listen();
  await consoleB.listen();

  const originA = `http://127.0.0.1:${portA}`;
  const originB = `http://127.0.0.1:${portB}`;

  try {
    // 1. Unauthenticated GET /admin returns login page with strict security headers
    const r0 = await fetch(`${originA}/admin`);
    assert.equal(r0.status, 200);
    assert.equal(r0.headers.get('x-frame-options'), 'DENY');
    assert.equal(r0.headers.get('referrer-policy'), 'same-origin');
    assert.match(r0.headers.get('content-security-policy'), /default-src 'none'/);
    assert.match(await r0.text(), /Connexion/);

    // 2. Untrusted Origin & cross-site Sec-Fetch-Site rejected (403)
    const rBadOrig = await fetch(`${originA}/admin/login`, {
      method: 'POST',
      headers: { Origin: 'https://evil.invalid', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ credential: ownerCred })
    });
    assert.equal(rBadOrig.status, 403);
    const rCross = await fetch(`${originA}/admin`, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(rCross.status, 403);

    // 3. Valid login -> 303 + HttpOnly SameSite=Strict cookie; session persisted hashed in DB
    const rLogin1 = await fetch(`${originA}/admin/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Origin: originA, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ credential: ownerCred })
    });
    assert.equal(rLogin1.status, 303);
    const setCookie1 = rLogin1.headers.get('set-cookie');
    assert.match(setCookie1, /aimh_local_admin=[A-Za-z0-9_-]{43}; Path=\/admin; HttpOnly; SameSite=Strict; Max-Age=1800/);
    const cookie1 = setCookie1.split(';')[0];
    const rawSess1 = cookie1.split('=')[1];

    const dbSess = await poolA.query('SELECT session_hash FROM aimh_admin_sessions');
    assert.equal(dbSess.length, 1);
    assert.equal(dbSess[0].session_hash, hash(rawSess1));

    // Authenticated GET /admin renders counts without leaking secrets or identities
    const rDash = await fetch(`${originA}/admin`, { headers: { Cookie: cookie1 } });
    assert.equal(rDash.status, 200);
    const dashHtml = await rDash.text();
    assert.match(dashHtml, /Agents statiques actifs<\/small><strong>1<\/strong>/);
    assert.ok(!dashHtml.includes(ownerCred) && !dashHtml.includes('synthetic_agent'));
    const csrfMatch = dashHtml.match(/name="csrf" value="([a-f0-9]{64})"/);
    assert.ok(csrfMatch);
    const csrfToken = csrfMatch[1];

    // 4. Re-login rotates session (old session deleted)
    const rLogin2 = await fetch(`${originA}/admin/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Origin: originA, Cookie: cookie1, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ credential: ownerCred })
    });
    assert.equal(rLogin2.status, 303);
    const cookie2 = rLogin2.headers.get('set-cookie').split(';')[0];
    assert.notEqual(cookie2, cookie1);
    // Old session no longer accepted
    const rOld = await fetch(`${originA}/admin`, { headers: { Cookie: cookie1 } });
    assert.match(await rOld.text(), /Connexion/);

    // 5. CSRF protection on logout
    const rBadCsrf = await fetch(`${originA}/admin/logout`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Origin: originA, Cookie: cookie2, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: '0'.repeat(64) })
    });
    assert.equal(rBadCsrf.status, 403);

    // Fetch fresh CSRF for cookie2 and logout cleanly
    const dash2 = await (await fetch(`${originA}/admin`, { headers: { Cookie: cookie2 } })).text();
    const csrf2 = dash2.match(/name="csrf" value="([a-f0-9]{64})"/)[1];
    assert.notEqual(csrf2, csrfToken);
    const rLogout = await fetch(`${originA}/admin/logout`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Origin: originA, Cookie: cookie2, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: csrf2 })
    });
    assert.equal(rLogout.status, 303);
    assert.match(rLogout.headers.get('set-cookie'), /Max-Age=0/);
    assert.equal((await poolA.query('SELECT COUNT(*) AS n FROM aimh_admin_sessions'))[0].n, 0n);

    // 6. Session expiration (advance clock by 1801s -> new window, login, then expire)
    nowMs += 901_000;
    const rLogin3 = await fetch(`${originA}/admin/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Origin: originA, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ credential: ownerCred })
    });
    assert.equal(rLogin3.status, 303);
    const cookie3 = rLogin3.headers.get('set-cookie').split(';')[0];
    nowMs += 1_801_000;
    const rExp = await fetch(`${originA}/admin`, { headers: { Cookie: cookie3 } });
    assert.equal(rExp.status, 200);
    assert.match(await rExp.text(), /Connexion/);
    assert.match(rExp.headers.get('set-cookie'), /Max-Age=0/);

    // 7. Concurrent login rate limit (5 attempts / 15-min window) across TWO MariaDB pools
    nowMs += 901_000;
    const attempts = await Promise.all([
      fetch(`${originA}/admin/login`, { method: 'POST', headers: { Origin: originA, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ credential: wrongCred }) }),
      fetch(`${originB}/admin/login`, { method: 'POST', headers: { Origin: originB, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ credential: wrongCred }) }),
      fetch(`${originA}/admin/login`, { method: 'POST', headers: { Origin: originA, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ credential: wrongCred }) }),
      fetch(`${originB}/admin/login`, { method: 'POST', headers: { Origin: originB, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ credential: wrongCred }) }),
      fetch(`${originA}/admin/login`, { method: 'POST', headers: { Origin: originA, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ credential: wrongCred }) }),
      fetch(`${originB}/admin/login`, { method: 'POST', headers: { Origin: originB, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ credential: wrongCred }) }),
      fetch(`${originA}/admin/login`, { method: 'POST', headers: { Origin: originA, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ credential: wrongCred }) })
    ]);
    const codes = attempts.map(r => r.status);
    assert.equal(codes.filter(c => c === 401).length, 5);
    assert.equal(codes.filter(c => c === 429).length, 2);

    // 8. MariaDB outage -> 503 Service indisponible without SQL details
    await poolB.end();
    const rDown = await fetch(`${originB}/admin/login`, {
      method: 'POST',
      headers: { Origin: originB, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ credential: ownerCred })
    });
    assert.equal(rDown.status, 503);
    const downHtml = await rDown.text();
    assert.match(downHtml, /Service indisponible/);
    assert.ok(!/SQL|MariaDB|pool/i.test(downHtml));
  } finally {
    consoleA.server.closeIdleConnections?.();
    consoleB.server.closeIdleConnections?.();
    await new Promise(resolve => consoleA.server.close(resolve));
    await new Promise(resolve => consoleB.server.close(resolve));
    await poolA.end().catch(() => {});
    await poolB.end().catch(() => {});
  }
});
