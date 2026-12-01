#!/usr/bin/env node
// Isolated restore of a NOMADE backup: never touches the running installation.
//   nomade-restore.mjs --file <backup.nbk> --key <backup.key> --into <new dir> [--db-url mariadb://.../<new empty database>]
// Verifies the archive (authenticated encryption + per-file SHA-256), rebuilds the vault
// from its Git bundle and, if asked, loads the database into a NEW, empty database.
import {parseArgs} from 'node:util';
import {readBackupKey, restoreBackup} from '../src/backup.mjs';

const {values: v} = parseArgs({options: {file: {type: 'string'}, key: {type: 'string'}, into: {type: 'string'}, 'db-url': {type: 'string'}}});
try {
  if (!v.file || !v.key || !v.into) throw Error('--file, --key and --into are required');
  const {manifest, vault} = await restoreBackup({file: v.file, key: await readBackupKey(v.key), intoDir: v.into, dbUrl: v['db-url'] ?? null});
  console.log(`NOMADE backup of ${manifest.created_at} restored in isolation: vault ${vault} at ${manifest.vault_head.slice(0, 12)}`);
} catch (e) { console.error('Restore refused: ' + String(e.message).slice(0, 200)); process.exitCode = 1; }
