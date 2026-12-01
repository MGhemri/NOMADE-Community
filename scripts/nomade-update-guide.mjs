#!/usr/bin/env node
// Refreshes the system project « NOMADE — Guide & Documentation » after an update: restores
// the official guide of the installed version under 00_NOMADE/ and commits it. A local edit
// of the guide is never lost: it is copied to 01_Inbox/Guide-modifications/<date>/ first.
//   nomade-update-guide.mjs --vault <vault dir> [--guide <docs/guide dir>]
// The next runner generation serves the refreshed guide.
import {parseArgs} from 'node:util';
import {DEFAULT_GUIDE, productVersion} from './nomade-init-vault.mjs';
import {readGuideSource, syncGuide} from '../src/system-guide.mjs';

export async function updateGuide({vault, guide = DEFAULT_GUIDE}) {
  return syncGuide({vault, source: await readGuideSource(guide), version: await productVersion()});
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const {values: v} = parseArgs({options: {vault: {type: 'string'}, guide: {type: 'string'}}});
  try {
    if (!v.vault) throw Error('--vault is required');
    const r = await updateGuide({vault: v.vault, guide: v.guide});
    console.log(`Guide ${r.version}: ${r.updated.length} page(s) refreshed` + (r.preserved.length ? `, local edits kept in ${r.preserved.join(', ')}` : ''));
  } catch (e) { console.error('Guide update refused: ' + String(e.message).slice(0, 200)); process.exitCode = 1; }
}
