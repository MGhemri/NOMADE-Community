// System project « NOMADE — Guide & Documentation » (EX-47): the official documentation of
// the installed version, placed in the vault under a reserved path, indexed like any note,
// read-only for agents and refreshed at every update. A local edit is never lost: it is
// copied to the inbox before the official version is restored.
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {SYSTEM_PATH_PREFIX, SYSTEM_PROJECT_ID} from './project-map.mjs';

const run = promisify(execFile);
const sha = b => createHash('sha256').update(b).digest('hex');
export const GUIDE_DIR = SYSTEM_PATH_PREFIX + 'Guide/';
export const GUIDE_MANIFEST = SYSTEM_PATH_PREFIX + 'guide-manifest.json';
export const GUIDE_FIRST = 'index.md';
const GUIDE_INDEXES = ['en-index.md', GUIDE_FIRST];
const MAX_MAP_NOTES = 6;

export async function readGuideSource(dir) {
  const names = (await readdir(dir)).filter(n => /^[a-z0-9-]+\.md$/.test(n)).sort((a, b) => (a === GUIDE_FIRST ? -1 : b === GUIDE_FIRST ? 1 : a.localeCompare(b)));
  if (!names.includes(GUIDE_FIRST)) throw Error('The guide needs an index.md');
  const files = new Map();
  for (const n of names) files.set(n, await readFile(join(dir, n)));
  return files;
}

export function guideProject(files) {
  const notes = [...GUIDE_INDEXES.filter(name => files.has(name)), ...[...files.keys()].filter(name => !GUIDE_INDEXES.includes(name))];
  return Object.freeze({id: SYSTEM_PROJECT_ID, name: 'NOMADE — Guide & Documentation', kind: 'system', status: 'active',
    notes: notes.slice(0, MAX_MAP_NOTES).map(n => GUIDE_DIR + n)});
}

// Installs or refreshes the guide in the vault and commits it. Returns what changed and
// which local edits were preserved (copied to 01_Inbox/Guide-modifications/<stamp>/).
export async function syncGuide({vault, source, version, now = () => new Date(), commit = true}) {
  const dir = join(vault, GUIDE_DIR);
  await mkdir(dir, {recursive: true, mode: 0o750});
  const manifest = JSON.parse(await readFile(join(vault, GUIDE_MANIFEST), 'utf8').catch(() => '{"files":{}}'));
  const stamp = now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const preserved = [], updated = [];
  const keep = async (name, raw) => {
    const to = join(vault, '01_Inbox', 'Guide-modifications', stamp);
    await mkdir(to, {recursive: true, mode: 0o750});
    await writeFile(join(to, name), raw, {mode: 0o640});
    preserved.push('01_Inbox/Guide-modifications/' + stamp + '/' + name);
  };
  const present = new Set((await readdir(dir)).filter(n => n.endsWith('.md')));
  for (const name of present) {
    const raw = await readFile(join(dir, name));
    const official = manifest.files[name];
    if (official !== undefined && sha(raw) !== official) await keep(name, raw);       // edited locally
    if (official === undefined && !source.has(name)) await keep(name, raw);           // added locally
    if (!source.has(name)) { await rm(join(dir, name)); updated.push(name); }
  }
  const files = {};
  for (const [name, raw] of source) {
    files[name] = sha(raw);
    const current = present.has(name) ? await readFile(join(dir, name)) : null;
    if (!current || !current.equals(raw)) { await writeFile(join(dir, name), raw, {mode: 0o640}); updated.push(name); }
  }
  await writeFile(join(vault, GUIDE_MANIFEST), JSON.stringify({version, files}, null, 1) + '\n', {mode: 0o640});
  if (commit) {
    const git = (...a) => run('git', ['-C', vault, '-c', 'user.name=NOMADE', '-c', 'user.email=nomade@localhost.invalid', '-c', 'commit.gpgsign=false', ...a]);
    await git('add', '-A', '--', SYSTEM_PATH_PREFIX, ...(preserved.length ? ['01_Inbox/Guide-modifications'] : []));
    const staged = (await git('diff', '--cached', '--name-only')).stdout.trim();
    if (staged) await git('commit', '-q', '-m', `NOMADE: guide ${version}`);
  }
  return {updated, preserved, version};
}
