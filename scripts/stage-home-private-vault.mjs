import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {lstat, mkdir, readFile, realpath, writeFile} from 'node:fs/promises';
import {dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {parseArgs} from 'node:util';
import {MAX_NOTE_BYTES, approvedManifest} from '../src/home-documentary-reader.mjs';
import {openHomeLocalVault, openHomeLocalVaultSnapshot} from '../src/home-local-vault.mjs';
import {attestMoves, readOwnerRecords} from '../src/owner-records.mjs';

const names = ['repo', 'manifest', 'manifest-sha256', 'project-map', 'withheld-list', 'destination', 'protected-vault'];
// Optional (NRP-lite moves): the generation served before this staging and the owner's private
// runner state. A recorded move is attested only if its old path was served there.
// The previous generation is the APPROVED one: opened from its documentary profile (root + pins).
const optional = ['previous-profile', 'owner-state'];
const {values:args} = parseArgs({options:Object.fromEntries([...names, ...optional].map(key => [key, {type:'string'}]))});
const sha = data => createHash('sha256').update(data).digest('hex');
const inside = (root, path) => {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
};
const readMetadata = async (file, max) => {
  const st = await lstat(file);
  if (!st.isFile() || st.size > max) throw Error('Invalid approved metadata file');
  return readFile(file);
};

async function stage() {
  if (names.some(key => !args[key])) throw Error('Explicit repository, metadata, and protected paths required');
  const repo = await realpath(args.repo);
  const vault = await realpath(args['protected-vault']);
  const target = resolve(args.destination);
  const parent = await realpath(dirname(target));
  if (parent !== dirname(target) || inside(vault, repo) || inside(repo, vault) || inside(vault, target) ||
      inside(target, vault) || inside(repo, target) || inside(target, repo)) throw Error('Snapshot paths must be separate');
  const git = (...command) => execFileSync('git', ['-C', repo, ...command], {
    windowsHide:true, maxBuffer:MAX_NOTE_BYTES + 65536, stdio:['ignore', 'pipe', 'pipe']
  });
  const gitDir = await realpath(git('rev-parse', '--absolute-git-dir').toString('utf8').trim());
  if (inside(vault, gitDir) || inside(gitDir, vault)) throw Error('Original vault forbidden');
  const manifestRaw = await readMetadata(args.manifest, 65536);
  const projectMapRaw = await readMetadata(args['project-map'], 8192);
  const withheldPaths = JSON.parse((await readMetadata(args['withheld-list'], 65536)).toString('utf8'));
  if (sha(manifestRaw) !== args['manifest-sha256']) throw Error('Approved manifest SHA-256 mismatch');
  const {commit, notes} = approvedManifest(JSON.parse(manifestRaw.toString('utf8')));
  if (git('rev-parse', '--verify', `${commit}^{commit}`).toString().trim() !== commit) throw Error('Approved revision unavailable');
  const tree = git('rev-parse', `${commit}^{tree}`).toString().trim();

  // Write only to a new private directory. An incomplete copy has no READY marker.
  await mkdir(target, {mode:0o700});
  const root = join(target, 'notes');
  await mkdir(root, {mode:0o700});
  for (const note of notes.values()) {
    const metadata = git('ls-tree', '-z', commit, '--', `:(literal)${note.path}`).toString('utf8');
    if (!/^100644 blob [a-f0-9]{40}\t/.test(metadata) || metadata.split('\t')[1] !== `${note.path}\0`) {
      throw Error('Snapshot must contain only approved regular files');
    }
    const data = git('cat-file', 'blob', `${commit}:${note.path}`);
    if (data.length !== note.bytes || sha(data) !== note.sha256) throw Error('Approved source fingerprint mismatch');
    const out = join(root, note.path);
    await mkdir(dirname(out), {recursive:true, mode:0o700});
    await writeFile(out, data, {flag:'wx', mode:0o600});
  }
  const policy = {approved_commit:commit, root_tree:tree, withheld_paths:withheldPaths};
  if (Boolean(args['previous-profile']) !== Boolean(args['owner-state'])) throw Error('Previous profile and owner state go together');
  if (args['previous-profile']) {
    const profile = JSON.parse((await readMetadata(args['previous-profile'], 4096)).toString('utf8'));
    if (typeof profile.root !== 'string' || !isAbsolute(profile.root)) throw Error('Previous documentary profile required');
    const previous = await openHomeLocalVaultSnapshot(profile.root, {pin: profile});
    const records = await readOwnerRecords(await realpath(args['owner-state']));
    const served = new Set([...notes.keys()].filter(path => !withheldPaths.includes(path)));
    const moves = attestMoves(records?.moves, {previousServed: new Set(previous.reader.notes.keys()), previousAttested: previous.nrp.ownerRecords.moves, served});
    if (records) policy.nrp = {schema:1, owner_records:{schema:1, arbitrations:records.arbitrations ?? [], moves}, reception:{}, receipts:[]};
  }
  await writeFile(join(target, 'manifest.json'), manifestRaw, {flag:'wx', mode:0o600});
  await writeFile(join(target, 'project-map.json'), projectMapRaw, {flag:'wx', mode:0o600});
  await writeFile(join(target, 'mcp-policy.json'), JSON.stringify(policy) + '\n', {flag:'wx', mode:0o600});
  const memory = await openHomeLocalVault(target, ['staging-reader']);
  const actor = {id:'staging-reader', scopes:['read']};
  const orientation = await memory.call(actor, 'vault_bootstrap_memory', {mode:'project_map'});
  const index = await memory.call(actor, 'vault_list_notes', {});
  await writeFile(join(target, 'READY'), `${commit}\n`, {flag:'wx', mode:0o600});
  console.log(JSON.stringify({commit, stored:notes.size, readable:index.notes.length, projects:orientation.projects.length}));
}

stage().catch(() => {
  console.error('Private vault staging refused. Check the pinned Git revision, metadata, and destination permissions.');
  process.exitCode = 1;
});
