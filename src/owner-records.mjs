// Owner records store (docs/NOMADE_NRP_LITE.md §4.4, §7): explicit arbitrations and attested
// moves, kept in the owner's PRIVATE runner state directory (never in the vault, never
// reachable by an agent). The publication chain copies them into the pinned generation policy.
import {randomBytes} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {validateOwnerRecords} from '../packages/nomade-context/index.mjs';
import {assertPrivateDir} from './doc-lock.mjs';

export const OWNER_RECORDS_FILE = 'owner-records.json';

export async function readOwnerRecords(stateDir) {
  let text;
  try { text = await fs.readFile(path.join(stateDir, OWNER_RECORDS_FILE), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  const records = JSON.parse(text);
  validateOwnerRecords(records); // refuses a malformed file: nothing is published from it
  return records;
}

// Atomic replace (temporary file + rename), mode 0600, validated before writing.
export async function writeOwnerRecords(stateDir, records) {
  await assertPrivateDir(stateDir);
  validateOwnerRecords(records);
  const file = path.join(stateDir, OWNER_RECORDS_FILE), tmp = file + '.' + randomBytes(6).toString('hex') + '.tmp';
  const fh = await fs.open(tmp, 'wx', 0o600);
  try { await fh.writeFile(JSON.stringify(records, null, 1) + '\n'); await fh.sync(); } finally { await fh.close(); }
  await fs.rename(tmp, file);
  return records;
}

// Attested moves (contract §7): the OLD perimeter must be proven by the generation that served
// it, the NEW one by the generation being built. A move recorded by the owner is attested when
//  - its old path was a served (non-withheld) note of the previous generation and its new path
//    is served now while the old one is not (proof made at staging, where the rename lands), or
//  - the previous generation's pinned record already attested it (carried forward), the new
//    path still served and the old one still absent.
// Anything else is dropped: the old path then answers like any unknown note.
export function attestMoves(ownerMoves, {previousServed, previousAttested = [], served}) {
  const attested = new Set(previousAttested.map(m => m.from + '\0' + m.to));
  return (ownerMoves ?? []).filter(m => served.has(m.to) && !served.has(m.from)
    && (previousServed.has(m.from) || attested.has(m.from + '\0' + m.to)));
}
