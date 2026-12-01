// PR-05a: a NEW installation is configured without any personal value, its owner
// material is created once, and the schema migrations are idempotent.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {chmod, mkdtemp, readFile, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import mariadb from 'mariadb';
import {initConfig} from '../scripts/nomade-init.mjs';
import {HOME_MIGRATIONS, migrate} from '../scripts/nomade-migrate.mjs';
import {homeConnectorIdentity, parseClaudeHomeClient} from '../src/home-connector-identity.mjs';
import {HOME_SESSION_DEFAULT, parseHomeSessionRefresh} from '../src/home-session-refresh.mjs';
import {validateAdminUiConfig} from '../src/home-admin-wiring.mjs';
import {assertNoFixtureFlags, parseAutoPublish} from '../src/home-consent-signals.mjs';
import {totpAt} from '../src/owner-factor.mjs';

const sha = v => createHash('sha256').update(v).digest('hex');
const fromBase32 = s => { const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = 0, v = 0; const out = []; for (const c of s) { v = (v << 5) | a.indexOf(c); bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } } return Buffer.from(out); };

async function freshDir() { const d = await mkdtemp(join(tmpdir(), 'nomade-init-')); await chmod(d, 0o700); return d; }

test('init writes a generic configuration accepted by the Home validators, with hashes only', async () => {
  const dir = await freshDir();
  try {
    const {config} = await initConfig({configDir: dir, origin: 'https://memory.example.org', claude: true});
    const onDisk = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
    assert.deepEqual(onDisk, config);
    assert.equal(homeConnectorIdentity(onDisk.origin).rpID, 'memory.example.org');
    assert.equal(validateAdminUiConfig(onDisk.adminUi, {ownerCredentialHash: onDisk.ownerCredentialHash, hasDocumentary: true}).privatePort, 8443);
    assert.equal(parseAutoPublish(onDisk), null);
    assert.doesNotThrow(() => assertNoFixtureFlags(onDisk));
    assert.equal(onDisk.claudeClient.clientId, 'nomade-home-claude');
    assert.match(onDisk.claudeClient.activation, /^[a-f0-9]{32}$/);
    // Bounded transparent sessions for each configured reader only (PR-07), accepted by the Home parser.
    assert.deepEqual(onDisk.sessionRefresh, {claude: {...HOME_SESSION_DEFAULT}});
    assert.deepEqual(Object.keys(parseHomeSessionRefresh(onDisk.sessionRefresh, {chatgpt: null, claude: parseClaudeHomeClient(onDisk.claudeClient), antigravity: null})), ['nomade-home-claude']);
    const bootstrap = JSON.parse(await readFile(join(dir, 'owner-bootstrap.json'), 'utf8'));
    assert.equal(onDisk.ownerCredentialHash, sha(bootstrap.ownerCredential));
    assert.equal(onDisk.adminUi.adminTokenHash, sha(bootstrap.adminCredential));
    assert.ok(!JSON.stringify(onDisk).includes(bootstrap.ownerCredential) && !JSON.stringify(onDisk).includes(bootstrap.adminCredential), 'no clear owner secret in config');
    assert.equal(bootstrap.console, 'https://memory.example.org:8443/admin');
    assert.equal((await stat(join(dir, 'owner-bootstrap.json'))).mode & 0o777, 0o600);
    // The TOTP URI enrols the exact key the server checks.
    const secret = new URL(bootstrap.ownerTotp).searchParams.get('secret');
    assert.deepEqual(fromBase32(secret), Buffer.from(onDisk.ownerTotpKey, 'base64url'));
    assert.equal(totpAt(fromBase32(secret), 123), totpAt(Buffer.from(onDisk.ownerTotpKey, 'base64url'), 123));
    // Never overwritten.
    await assert.rejects(initConfig({configDir: dir, origin: 'https://memory.example.org'}), /EEXIST/);
  } finally { await rm(dir, {recursive: true, force: true}); }
});

test('init refuses non-canonical origins and unprotected directories', async () => {
  const dir = await freshDir();
  try {
    for (const origin of ['http://memory.example.org', 'https://127.0.0.1', 'https://memory.example.org:8443', 'https://memory.example.org/path', 'https://x.test'])
      await assert.rejects(initConfig({configDir: dir, origin}), /origin|HTTPS/i, origin);
    await chmod(dir, 0o777);
    await assert.rejects(initConfig({configDir: dir, origin: 'https://memory.example.org'}), /protected/);
    await chmod(dir, 0o700);
    await assert.rejects(initConfig({configDir: dir, origin: 'https://memory.example.org', adminPort: 443}), /admin UI/);
  } finally { await rm(dir, {recursive: true, force: true}); }
});

const url = process.env.MARIADB_TEST_URL;
test('migrations create the Home schema and are idempotent', {skip: !url}, async () => {
  const u = new URL(url);
  const admin = await mariadb.createConnection({host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password)});
  const db = 'nomade_install_test';
  try {
    await admin.query(`DROP DATABASE IF EXISTS \`${db}\``); await admin.query(`CREATE DATABASE \`${db}\``);
    const target = new URL(url); target.pathname = '/' + db;
    assert.deepEqual(await migrate(target.href), HOME_MIGRATIONS);
    const tables = async () => (await admin.query(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema=? ORDER BY 1`, [db])).map(r => r.t);
    const first = await tables();
    for (const t of ['aimh_admin_sessions', 'aimh_oidc_revoked_grants', 'aimh_owner_factor', 'aimh_owner_passkey_guard', 'aimh_vault_proposal_guard', 'aimh_vault_proposals']) assert.ok(first.includes(t), t);
    await migrate(target.href); // second run: no error, same schema, same singleton rows
    assert.deepEqual(await tables(), first);
    assert.equal((await admin.query(`SELECT COUNT(*) AS n FROM \`${db}\`.aimh_owner_factor`))[0].n, 1n);
  } finally { await admin.query(`DROP DATABASE IF EXISTS \`${db}\``).catch(() => {}); await admin.end(); }
});
