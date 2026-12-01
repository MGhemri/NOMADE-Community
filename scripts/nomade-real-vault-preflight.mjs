#!/usr/bin/env node
// Read-only. Usage: nomade-real-vault-preflight.mjs --config FILE   (same config file as nomade-owner-runner.mjs, plus backup_ref, service_uid?)
import {readFile} from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import {parseArgs} from 'node:util';
import {realVaultPreflight} from '../src/doc-real-vault-preflight.mjs';

const {values: v} = parseArgs({options: {config: {type: 'string'}}});
try {
  if (!v.config || !isAbsolute(v.config)) throw Error('Absolute --config required');
  const report = await realVaultPreflight(JSON.parse(await readFile(v.config, 'utf8')));
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.ready ? 0 : 2;
} catch (e) { console.error('Preflight refused:', String(e.message).slice(0, 200)); process.exitCode = 1; }
