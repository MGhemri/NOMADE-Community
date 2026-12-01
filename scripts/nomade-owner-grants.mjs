#!/usr/bin/env node
// Local owner control over OAuth grants (no HTTP route, no new transport). Same authority as the OAuth provider:
// the adapter's tombstone table, written under the adapter's own lock, so the router, the proposal gateway and the
// offline applicator all refuse the grant immediately. Every action is appended to the hash-chained owner journal.
//   nomade-owner-grants.mjs --config FILE list
//   nomade-owner-grants.mjs --config FILE revoke --grant REF
//   nomade-owner-grants.mjs --config FILE revoke --client CLIENT_ID
// config (JSON, owner-protected): {db: {host, port, user, password, database}, encryption_key (base64url, 32 bytes), journal_dir}
// Expiry and revocation are reported apart: an expired grant is NOT revoked (it simply lapses); only a tombstone is a revocation.
import {readFile, mkdir} from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import {parseArgs} from 'node:util';
import mariadb from 'mariadb';
import {DocJournal} from '../src/doc-journal.mjs';
import {createOidcAdapter, makeOidcCodec} from '../src/oidc-adapter.mjs';

const {values: v, positionals} = parseArgs({options: {config: {type: 'string'}, grant: {type: 'string'}, client: {type: 'string'}}, allowPositionals: true});
let pool = null;
try {
  if (!v.config || !isAbsolute(v.config)) throw Error('Absolute --config required');
  const c = JSON.parse(await readFile(v.config, 'utf8'));
  if (!isAbsolute(c.journal_dir ?? '')) throw Error('Absolute journal_dir required');
  const key = Buffer.from(c.encryption_key, 'base64url');
  if (key.length !== 32) throw Error('Invalid encryption key');
  pool = mariadb.createPool({host: c.db.host, port: c.db.port ?? 3306, user: c.db.user, password: c.db.password, database: c.db.database, connectionLimit: 2, acquireTimeout: 3000});
  await mkdir(c.journal_dir, {recursive: true, mode: 0o700});
  const journal = new DocJournal(c.journal_dir);
  const codec = makeOidcCodec(key), t = Math.floor(Date.now() / 1000);
  const grants = async () => {
    const rows = await pool.query("SELECT id_hash, ciphertext, expires_at FROM aimh_oidc_store WHERE kind='Grant'");
    const dead = new Set((await pool.query('SELECT grant_hash FROM aimh_oidc_revoked_grants')).map(r => r.grant_hash));
    return rows.map(r => {
      let clientId = null;
      try { clientId = codec.decrypt('Grant', r.id_hash, r.ciphertext).clientId ?? null; } catch { /* unreadable stays visible as unknown */ }
      return {grant_ref: r.id_hash, client_id: clientId, expires_at: r.expires_at === null ? null : Number(r.expires_at),
        state: dead.has(r.id_hash) ? 'revoked' : r.expires_at !== null && Number(r.expires_at) <= t ? 'expired' : 'active'};
    });
  };
  const [action] = positionals;
  if (action === 'list') console.log(JSON.stringify(await grants(), null, 2));
  else if (action === 'revoke') {
    if ((v.grant === undefined) === (v.client === undefined)) throw Error('Give exactly one of --grant or --client');
    const targets = v.grant !== undefined ? [v.grant] : (await grants()).filter(g => g.client_id === v.client && g.state !== 'revoked').map(g => g.grant_ref);
    const Adapter = createOidcAdapter({pool, encryptionKey: key, protectGrantRevocation: true});
    for (const ref of targets) {
      await Adapter.revokeFamilyByGrantRef(ref);
      await journal.append('owner_grant_revoked', {grant_ref: ref, by: 'owner', via: v.grant !== undefined ? 'grant' : 'client'});
    }
    console.log(JSON.stringify({revoked: targets}));
  } else throw Error('Usage: list | revoke --grant REF | revoke --client ID');
} catch (e) { console.error('Refused:', String(e.message).slice(0, 200)); process.exitCode = 1; }
finally { await pool?.end().catch(() => {}); }
