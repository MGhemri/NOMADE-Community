#!/usr/bin/env node
// Encrypted backup of a NOMADE installation (database, vault history, configuration).
//   nomade-backup.mjs --config <backup.json>
// backup.json (owner-protected): {db_url, vault, config_files: [...], key_file, out_dir,
//   copy_to?: <mounted off-machine directory>, retain?: 14}
// The key file (32 random bytes, 0600) is created once by the owner, e.g.
//   head -c 32 /dev/urandom > backup.key && chmod 600 backup.key
// and kept ALSO outside this machine: without it no backup can be restored.
import {readFile} from 'node:fs/promises';
import {parseArgs} from 'node:util';
import {createBackup, readBackupKey} from '../src/backup.mjs';

const {values: v} = parseArgs({options: {config: {type: 'string'}}});
try {
  if (!v.config) throw Error('--config required');
  const c = JSON.parse(await readFile(v.config, 'utf8'));
  const {file, copyVerified} = await createBackup({dbUrl: c.db_url, vault: c.vault, configFiles: c.config_files ?? [], key: await readBackupKey(c.key_file),
    outDir: c.out_dir, copyTo: c.copy_to ?? null, runtime: c.runtime ?? null, retain: c.retain ?? 14});
  console.log('NOMADE backup written: ' + file + (copyVerified ? ' (external copy verified)' : ''));
} catch (e) { console.error('Backup refused: ' + String(e.message).slice(0, 200)); process.exitCode = 1; }
