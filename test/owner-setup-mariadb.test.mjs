// First-run owner setup security & UX tests:
// - private root `/` redirects to `/admin`
// - one-time setup link: anonymous refused, replay refused, concurrent claim (exactly 1 wins),
//   expired token refused, restart mid-setup preserves progress, QR SVG rendered inline,
//   completion permanently locks setup and enables login with owner password + TOTP,
//   explicit --recovery re-opens setup.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import mariadb from 'mariadb';
import {makeLocalAdminConsole} from '../src/local-admin-console.mjs';
import {loadUiAssets} from '../src/admin-ui.mjs';
import {makeOwnerFactor, totpAt} from '../src/owner-factor.mjs';
import {formatTotpUri, getSetupState, issueSetupToken} from '../src/owner-setup.mjs';
import {qrMatrix, qrSvg} from '../src/qr-svg.mjs';

const dbUrl = process.env.MARIADB_TEST_URL || process.env.NOMADE_STORAGE_TEST_URL;
const gate = {skip: !dbUrl && 'MARIADB_TEST_URL required'};
const sha = s => createHash('sha256').update(s).digest('hex');

test('qrSvg produces valid inline SVG with no external URLs for otpauth URI', () => {
  // Seed generated per run: no TOTP secret, real or fictitious, is ever committed.
  const svg = qrSvg(formatTotpUri(randomBytes(20).toString('base64url')).uri);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 \d+ \d+"/);
  assert.ok(!/https?:\/\/(?!www\.w3\.org\/2000\/svg)/.test(svg));
  assert.ok(svg.includes('<path d="M'));
});

test('qrMatrix draws every alignment pattern for versions 7-10, including those crossing the timing tracks', () => {
  // ~176 bytes selects version 8 (size 49, alignment centers 6, 24, 42).
  const m = qrMatrix('otpauth://totp/NOMADE:' + 'x'.repeat(116) + '?secret=ABCDEFGHIJKLMNOPQRSTUVWXYZ234567&issuer=NOMADE');
  assert.equal(m.length, 49);
  for (const [r, c] of [[6, 24], [24, 6], [24, 24], [42, 24], [24, 42]]) {
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {
      assert.equal(Boolean(m[r + dr][c + dc]), Math.max(Math.abs(dr), Math.abs(dc)) !== 1, `alignment (${r},${c}) offset (${dr},${dc})`);
    }
  }
});

test('first-run owner setup: single-use, concurrent claims, expiration, restart persistence, permanent lock and recovery', gate, async t => {
  const u = new URL(dbUrl);
  const pool = mariadb.createPool({host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: decodeURIComponent(u.pathname.slice(1)), multipleStatements: true, connectionLimit: 6});
  t.after(() => pool.end().catch(() => {}));

  const dbDir = join(import.meta.dirname, '..', 'db');
  for (const m of ['005-admin-console.sql', '006-owner-factor.sql', '010-owner-auth.sql', '011-owner-setup.sql']) {
    await pool.query(await readFile(join(dbDir, m), 'utf8'));
  }
  await pool.query("DELETE FROM aimh_admin_sessions; DELETE FROM aimh_owner_attempts; UPDATE aimh_owner_factor SET last_step=0 WHERE id=1; UPDATE aimh_owner_setup SET state='pending', token_hash=NULL, token_expires_at=NULL, claimed_session_hash=NULL, claimed_at=NULL, owner_label=NULL, password_salt=NULL, password_hash=NULL, totp_verified_at=NULL, recovery_hashes=NULL, completed_at=NULL WHERE id=1;");

  const adminToken = randomBytes(32).toString('base64url');
  const totpKeyBuf = randomBytes(32);
  const totpKeyB64 = totpKeyBuf.toString('base64url');
  let nowMs = Date.now();
  const clock = () => nowMs;
  const secondFactor = makeOwnerFactor({pool, secret: totpKeyBuf, clock});
  const assets = loadUiAssets();
  const stubApi = {overview: async () => ({environment: 'local-test', vault: {available: false}, proposals: {writable: false}, counts: {}, agents_configured: 0})};

  let port = 18500 + Math.floor(Math.random() * 400), srv = null;
  async function startConsole() {
    const inst = makeLocalAdminConsole({
      pool, adminTokenHash: sha(adminToken), port, clock, secure: false,
      secondFactor, ui: {api: stubApi, assets}, ownerTotpKey: totpKeyB64
    });
    await new Promise((resolve, reject) => {
      inst.server.once('error', reject);
      inst.server.listen(port, '127.0.0.1', resolve);
    });
    srv = inst.server;
  }
  await startConsole();
  t.after(() => new Promise(r => srv?.close(r) ?? r()));

  const base = () => `http://127.0.0.1:${port}`;
  const req = (path, {method = 'GET', headers = {}, body} = {}) => fetch(base() + path, {method, headers: {Connection: 'close', ...headers}, body, redirect: 'manual'});

  // 1. Private root `/` redirects to `/admin`; login page has official slogan and NO old slogan
  const rootRes = await req('/');
  assert.equal(rootRes.status, 303);
  assert.equal(rootRes.headers.get('location'), '/admin');
  const loginHtml = await (await req('/admin')).text();
  assert.match(loginHtml, /Your memory\. Your infrastructure\. Any AI\./);
  assert.ok(!/One memory\. Anywhere\./i.test(loginHtml));

  // 2. Anonymous access to /admin/setup refused
  assert.equal((await req('/admin/setup')).status, 403);

  // 3. Expired token refused
  const exp = await issueSetupToken(pool, {ttlSeconds: 60, clock});
  nowMs += 65_000;
  const expired = await req('/admin/setup?token=' + exp.token);
  assert.equal(expired.status, 403);
  assert.match(await expired.text(), /expiré ou déjà utilisé/);

  // 4. Concurrent claims with a valid token: EXACTLY ONE wins
  const fresh = await issueSetupToken(pool, {ttlSeconds: 1800, clock});
  const external = await req('/admin/setup?token=' + fresh.token, {headers: {'Sec-Fetch-Site': 'cross-site'}});
  assert.equal(external.status, 403);
  assert.match(await external.text(), /barre d’adresse/);
  const [c1, c2] = await Promise.all([
    req('/admin/setup?token=' + fresh.token),
    req('/admin/setup?token=' + fresh.token)
  ]);
  const statuses = [c1.status, c2.status].sort();
  assert.deepEqual(statuses, [303, 403], 'concurrent claim must accept exactly once');
  const winner = c1.status === 303 ? c1 : c2;
  const setupCookie = winner.headers.get('set-cookie').split(';', 1)[0];

  // 5. Replay of the same token refused
  assert.equal((await req('/admin/setup?token=' + fresh.token)).status, 403);

  // 6. Wizard renders Step 1 (Welcome), Step 2 (Account), Step 3 (QR SVG inline) with progress bar
  const wiz1 = await (await req('/admin/setup', {headers: {Cookie: setupCookie}})).text();
  assert.match(wiz1, /Étape 1\/6/);
  assert.match(wiz1, /Commencer/);

  const wiz2Res = await req('/admin/setup?step=2', {headers: {Cookie: setupCookie}});
  assert.equal(wiz2Res.status, 200);
  const wiz2Html = await wiz2Res.text();
  const csrf = /name="csrf" value="([a-f0-9]{64})"/.exec(wiz2Html)?.[1];
  assert.ok(csrf);

  // 7. Save owner account + password -> advances to Step 3 (TOTP with inline QR SVG)
  const pw = 'NomadeQualOwnerPassword#2026!';
  const accRes = await req('/admin/setup/account', {
    method: 'POST',
    headers: {Cookie: setupCookie, Origin: base(), 'Content-Type': 'application/x-www-form-urlencoded'},
    // A valid 64-letter non-ASCII name must not break the TOTP QR (bounded QR account name).
    body: new URLSearchParams({csrf, label: '名'.repeat(64), password: pw, password_confirm: pw}).toString()
  });
  assert.equal(accRes.status, 303);
  assert.equal(accRes.headers.get('location'), '/admin/setup?step=3');

  // 8. Restart server mid-setup -> claimed session resumes automatically at Step 3 (TOTP QR SVG)
  srv.closeAllConnections?.();
  await new Promise(r => srv.close(r));
  await startConsole();
  const afterRestart = await req('/admin/setup', {headers: {Cookie: setupCookie}});
  assert.equal(afterRestart.status, 200);
  const step3Html = await afterRestart.text();
  assert.match(step3Html, /Étape 3\/6/);
  assert.match(step3Html, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);

  // 9. Verify first TOTP code -> Step 4; Step 5 only explains server-side recovery; complete (Step 6)
  // 11 minutes after the claim: past the passkey enrollment window, still inside the setup session.
  nowMs += 660_000;
  const otp = totpAt(totpKeyBuf, Math.floor(nowMs / 30000));
  const totpRes = await req('/admin/setup/totp', {
    method: 'POST',
    headers: {Cookie: setupCookie, Origin: base(), 'Content-Type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams({csrf, otp}).toString()
  });
  assert.equal(totpRes.status, 303);
  assert.equal(totpRes.headers.get('location'), '/admin/setup?step=4');
  // An expired setup session is refused, even with the setup cookie (GET and POST).
  nowMs += 1801_000;
  assert.equal((await req('/admin/setup', {headers: {Cookie: setupCookie}})).status, 403);
  assert.equal((await req('/admin/setup/complete', {
    method: 'POST',
    headers: {Cookie: setupCookie, Origin: base(), 'Content-Type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams({csrf}).toString()
  })).status, 403);
  nowMs -= 1801_000;
  // TOTP verification renews the setup session, so passkey enrollment (step 4) is fresh again.
  const setupToken = setupCookie.split('=')[1].split(';')[0];
  const [renewed] = await pool.query('SELECT expires_at FROM aimh_admin_sessions WHERE session_hash=?', [sha(setupToken)]);
  assert.equal(Number(renewed.expires_at), Math.floor(nowMs / 1000) + 1800);
  assert.match(totpRes.headers.get('set-cookie') || '', /HttpOnly/);

  // No recovery-code mechanism is offered: step 5 points to the server-side procedure only.
  const step5 = await (await req('/admin/setup?step=5', {headers: {Cookie: setupCookie}})).text();
  assert.match(step5, /nomade-setup-link\.mjs --recovery/);
  assert.doesNotMatch(step5, /Générer|action="\/admin\/setup\/recovery"/);
  const recRes = await req('/admin/setup/recovery', {
    method: 'POST',
    headers: {Cookie: setupCookie, Origin: base(), 'Content-Type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams({csrf}).toString()
  });
  assert.notEqual(recRes.status, 200);
  await recRes.body?.cancel();

  const doneRes = await req('/admin/setup/complete', {
    method: 'POST',
    headers: {Cookie: setupCookie, Origin: base(), 'Content-Type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams({csrf}).toString()
  });
  assert.equal(doneRes.status, 303);
  assert.equal(doneRes.headers.get('location'), '/admin');

  // 10. Permanent lock: /admin/setup redirects to /admin; issueSetupToken without recovery refused
  const locked = await req('/admin/setup', {headers: {Cookie: setupCookie}});
  assert.equal(locked.status, 303);
  assert.equal(locked.headers.get('location'), '/admin');
  await assert.rejects(() => issueSetupToken(pool, {clock}), /already completed/);

  // 11. Owner can now log in with their chosen password!
  const loginRes = await req('/admin/login', {
    method: 'POST',
    headers: {Origin: base(), 'Content-Type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams({credential: pw}).toString()
  });
  assert.equal(loginRes.status, 303);

  // 12. Explicit recovery re-issues a setup link
  const recTok = await issueSetupToken(pool, {recovery: true, clock});
  assert.ok(recTok.token.length >= 32);
  // Recovery requires a new TOTP verification (the key may have been rotated) before completion.
  const afterRecovery = await getSetupState(pool);
  assert.equal(afterRecovery.state, 'pending');
  assert.equal(afterRecovery.totpVerified, false);
  assert.equal(afterRecovery.hasPassword, true);
});
