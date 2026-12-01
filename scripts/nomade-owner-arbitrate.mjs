#!/usr/bin/env node
// Owner tool (server side) for NRP-lite arbitrations and attested moves
// (docs/NOMADE_NRP_LITE.md §4.4, §7). Writes ONLY to the owner's private runner state
// directory; the next publication pins the records with the generation it serves.
//   keep   --state-dir <dir> --project <id> --key <key> --versions <v1,v2,...> --keep <v>
//   value  --state-dir <dir> --project <id> --key <key> --versions <v1,v2,...> --text "<value>"
//   move   --state-dir <dir> --from <old.md> --to <new.md> --vault <vault dir>   (records the sha256 of the new note as served)
//   list   --state-dir <dir>
// Versions are report_id values (16 hex) shown by the Context engine (sources, contests).
import {parseArgs} from 'node:util';
import {readOwnerRecords, writeOwnerRecords} from '../src/owner-records.mjs';
import {projectSanitizedNote, safeReadSourceFile} from '../src/home-documentary-source.mjs';

const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');

export async function arbitrate({stateDir, command, project, key, versions, keep, text, from, to, vault, clock = now}) {
  const records = (await readOwnerRecords(stateDir)) ?? {schema: 1, arbitrations: [], moves: []};
  records.arbitrations ??= []; records.moves ??= [];
  if (command === 'list') return records;
  if (command === 'keep' || command === 'value') {
    const list = String(versions ?? '').split(',').filter(Boolean);
    records.arbitrations.push({project, key, versions: list, decision: command, ...(command === 'keep' ? {keep} : {text}), at: clock()});
  } else if (command === 'move') {
    if (!vault) throw Error('--vault is required to record the content of the moved note');
    const note = await safeReadSourceFile(vault, to);
    // Same projection as the served generation (home-local-vault): the engine compares served content.
    records.moves.push({from, to, sha256: projectSanitizedNote(note.text, {redactInfrastructure: false}).sha256, at: clock()});
  } else throw Error('Unknown command (keep, value, move, list)');
  return writeOwnerRecords(stateDir, records); // validated before any write
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const {values: v, positionals} = parseArgs({allowPositionals: true, options: {'state-dir': {type: 'string'}, project: {type: 'string'}, key: {type: 'string'},
    versions: {type: 'string'}, keep: {type: 'string'}, text: {type: 'string'}, from: {type: 'string'}, to: {type: 'string'}, vault: {type: 'string'}}});
  try {
    if (!v['state-dir'] || positionals.length !== 1) throw Error('Usage: nomade-owner-arbitrate.mjs <keep|value|move|list> --state-dir <dir> ...');
    const r = await arbitrate({stateDir: v['state-dir'], command: positionals[0], project: v.project, key: v.key, versions: v.versions, keep: v.keep, text: v.text, from: v.from, to: v.to, vault: v.vault});
    console.log(positionals[0] === 'list' ? JSON.stringify(r, null, 1) : `Recorded. ${r.arbitrations.length} arbitration(s), ${r.moves.length} move(s); applied at the next publication.`);
  } catch (e) { console.error('Refused: ' + String(e.message).slice(0, 200)); process.exitCode = 1; }
}
