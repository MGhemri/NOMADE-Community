#!/usr/bin/env node
// First served generation of a NEW installation, in the standard snapshot format, from the
// vault's current commit: every Markdown note of the vault (byte-checked against the commit),
// a project map holding only the system guide project (no user project), an explicit empty exclusion list. Later generations come from the runner.
//   nomade-publish-initial.mjs --vault <dir> --out <generations dir> --profile <documentary.json to create>
// Writes the generation under <out>/<commit> and the pinned documentary profile
// (root, commit, activation, manifest/map/policy SHA-256) that Home serves. Never overwrites.
import {execFile} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {parseArgs} from 'node:util';
import {promisify} from 'node:util';
import {verifyGitReference} from '../src/doc-publish.mjs';
import {GUIDE_DIR, GUIDE_FIRST, guideProject} from '../src/system-guide.mjs';

const run = promisify(execFile);
const sha = v => createHash('sha256').update(v).digest('hex');

export async function publishInitial({vault, outDir, profileFile}) {
  const git = (...a) => run('git', ['-c', 'safe.directory=*', '-C', vault, ...a], {maxBuffer: 64 * 1024 * 1024}).then(r => r.stdout);
  const commit = (await git('rev-parse', 'HEAD')).trim();
  const tree = (await git('rev-parse', 'HEAD^{tree}')).trim();
  const paths = (await git('ls-tree', '-r', '--name-only', '-z', 'HEAD')).split('\0').filter(p => p.endsWith('.md'));
  if (!paths.length) throw Error('The vault holds no Markdown note to serve');
  const root = join(outDir, commit);
  await mkdir(outDir, {recursive: true, mode: 0o750});
  await mkdir(root, {mode: 0o750}); // fails if this generation already exists
  const entries = [], checked = [];
  for (const p of paths) {
    const raw = Buffer.from(await git('show', `HEAD:${p}`));
    await mkdir(join(root, 'notes', dirname(p)), {recursive: true, mode: 0o750});
    await writeFile(join(root, 'notes', p), raw, {mode: 0o640});
    entries.push({path: p, sha256: sha(raw), bytes: raw.length});
    checked.push({path: p, raw});
  }
  // Same guarantee as every later generation: each served note is byte-identical to the commit.
  await verifyGitReference({repoDir: vault, commit, files: checked});
  // No user project; the guide, when present, is the system project (EX-47).
  const guide = new Map(paths.filter(p => p.startsWith(GUIDE_DIR) && !p.slice(GUIDE_DIR.length).includes('/')).map(p => [p.slice(GUIDE_DIR.length), null]));
  const ordered = new Map([...guide].sort(([a], [b]) => (a === GUIDE_FIRST ? -1 : b === GUIDE_FIRST ? 1 : a.localeCompare(b))));
  const projects = guide.has(GUIDE_FIRST) ? [guideProject(ordered)] : [];
  const files = {'manifest.json': {commit, notes: entries}, 'project-map.json': {schema_version: 1, approved_commit: commit, projects},
    'mcp-policy.json': {approved_commit: commit, root_tree: tree, withheld_paths: []}};
  const pin = {commit};
  for (const [n, d] of Object.entries(files)) {
    const text = JSON.stringify(d);
    await writeFile(join(root, n), text, {mode: 0o640});
    pin[{'manifest.json': 'manifestSha256', 'project-map.json': 'projectMapSha256', 'mcp-policy.json': 'policySha256'}[n]] = sha(text);
  }
  await writeFile(join(root, 'READY'), commit + '\n', {mode: 0o640});
  const profile = {root, commit, activation: randomBytes(16).toString('hex'), manifestSha256: pin.manifestSha256, projectMapSha256: pin.projectMapSha256, policySha256: pin.policySha256};
  await writeFile(profileFile, JSON.stringify(profile, null, 1) + '\n', {mode: 0o640, flag: 'wx'});
  return profile;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const {values: v} = parseArgs({options: {vault: {type: 'string'}, out: {type: 'string'}, profile: {type: 'string'}}});
  try {
    for (const k of ['vault', 'out', 'profile']) if (!v[k]) throw Error(`--${k} required`);
    const profile = await publishInitial({vault: v.vault, outDir: v.out, profileFile: v.profile});
    console.log('First NOMADE generation published at ' + profile.root);
  } catch (e) { console.error('Initial publication refused: ' + String(e.message).slice(0, 200)); process.exitCode = 1; }
}
