#!/usr/bin/env node
// Applies the NOMADE Home schema to a MariaDB database, in order. Every migration is
// additive and idempotent (CREATE TABLE IF NOT EXISTS, INSERT IGNORE / ON DUPLICATE
// KEY): running it again on an installed database changes nothing (AUD-23).
//   nomade-migrate.mjs --db-url mariadb://user:password@127.0.0.1:3306/database
// The account needs CREATE on the database (installation or upgrade), not the
// service account, which keeps SELECT/INSERT/UPDATE/DELETE only.
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import mariadb from 'mariadb';

export const HOME_MIGRATIONS = Object.freeze(['004-oidc-store', '005-admin-console', '006-owner-factor', '007-oidc-revoked-grants', '009-vault-proposals', '010-owner-auth', '011-owner-setup']);

export async function migrate(dbUrl, {dir = join(import.meta.dirname, '..', 'db')} = {}) {
  const u = new URL(dbUrl);
  if (u.protocol !== 'mariadb:' || !u.pathname.slice(1)) throw Error('Expected mariadb://user:password@host:port/database');
  const conn = await mariadb.createConnection({host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password), database: decodeURIComponent(u.pathname.slice(1)), multipleStatements: true});
  try {
    for (const m of HOME_MIGRATIONS) await conn.query(await readFile(join(dir, m + '.sql'), 'utf8'));
  } finally { await conn.end(); }
  return HOME_MIGRATIONS;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const {values} = parseArgs({options: {'db-url': {type: 'string'}}});
  try {
    const url = values['db-url'] ?? process.env.NOMADE_DB_URL;
    if (!url) throw Error('--db-url or NOMADE_DB_URL required');
    const done = await migrate(url);
    console.log('NOMADE schema up to date: ' + done.join(', '));
  } catch (e) { console.error('Migration refused: ' + String(e.message).slice(0, 200)); process.exitCode = 1; }
}
