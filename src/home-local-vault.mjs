import {dirname, isAbsolute, join} from 'node:path';
import {lstat, realpath} from 'node:fs/promises';
import {ApprovedSnapshotReader, approvedManifest} from './home-documentary-reader.mjs';
import {ApprovedVaultMemory} from './home-documentary-memory.mjs';
import {validateNrpPolicy} from './home-nrp-policy.mjs';
import {validateProjectMap} from './project-map.mjs';
import {problem} from './operation-journal.mjs';
import {projectSanitizedNote, safeReadSourceFile} from './home-documentary-source.mjs';

class HomeLocalReader extends ApprovedSnapshotReader {
  #notes;
  #sourceRoot;
  #rootTree;

  constructor({commit, served, sourceRoot, rootTree}) {
    super({commit, notes:[...served.values()].map(note => note.projection)});
    this.#notes = served;
    this.#sourceRoot = sourceRoot;
    this.#rootTree = rootTree;
  }

  async snapshot() {
    return {rootTree:this.#rootTree};
  }

  async readVerified(path) {
    const approved = this.#notes.get(path);
    if (!approved) throw problem(404, 'Note unavailable');
    const {source, projection} = approved;
    const note = await readApprovedSource(this.#sourceRoot, source);
    const current = projectSanitizedNote(note.text, {redactInfrastructure:false});
    if (current.sha256 !== projection.sha256) throw problem(409, 'Private snapshot projection changed');
    return {
      raw:Buffer.from(current.content), full:current.content, n:projection,
      entry:{sha:current.git_blob_sha1},
      provenance:{source_sha256:source.sha256, projected:source.sha256 !== projection.sha256}
    };
  }
}

async function readApprovedSource(root, source) {
  let note;
  try {
    note = await safeReadSourceFile(root, source.path, source.bytes);
  } catch {
    throw problem(409, 'Private snapshot file is unavailable');
  }
  if (note.bytes !== source.bytes || note.sha256 !== source.sha256) throw problem(409, 'Private snapshot file changed');
  return note;
}

async function verifyOwned(path, directory, ancestor = false) {
  const stat = await lstat(path);
  const forbidden = ancestor ? 0o022 : 0o027;
  if (stat.uid !== 0 || (stat.mode & forbidden) || stat.isSymbolicLink() ||
      (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
    throw Error('Documentary snapshot ownership or mode refused');
  }
}

export async function openHomeLocalVaultSnapshot(root, {pin, serviceOwnership = false} = {}) {
  if (!isAbsolute(root)) throw Error('Explicit absolute private snapshot directory required');
  const before = await lstat(root);
  if (!before.isDirectory() || before.isSymbolicLink() || (process.platform !== 'win32' && (before.mode & 0o007))) {
    throw Error('Private snapshot directory must exclude access by other users');
  }
  const rootReal = await realpath(root);
  if (serviceOwnership) {
    if (!pin || !process.getuid || process.getuid() === 0 || rootReal !== root) throw Error('Dedicated documentary service account required');
    await verifyOwned(root, true);
    let ancestor = dirname(root);
    while (true) {
      await verifyOwned(ancestor, true, true);
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
  }
  const sourceRoot = join(rootReal, 'notes');
  const sourceStat = await lstat(sourceRoot);
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) throw Error('Unsafe private snapshot notes directory');
  const readPinned = async (name, limit, expected) => {
    if (serviceOwnership) await verifyOwned(join(rootReal, name), false);
    const data = await safeReadSourceFile(rootReal, name, limit);
    if (pin && data.sha256 !== expected) throw Error('Documentary metadata fingerprint mismatch');
    return data.text;
  };
  const readMetadata = () => Promise.all([
    readPinned('manifest.json', 65536, pin?.manifestSha256),
    readPinned('project-map.json', 8192, pin?.projectMapSha256),
    readPinned('mcp-policy.json', 262144, pin?.policySha256)
  ]);
  const [manifest, privateMap, policy] = (await readMetadata()).map(text => JSON.parse(text));
  const {commit, notes} = approvedManifest(manifest);
  if (pin) {
    // The exclusion list must be explicit; it may be empty (a new vault with nothing to withhold).
    if (commit !== pin.commit || !Array.isArray(policy.withheld_paths)) throw Error('Explicit documentary revision and exclusions required');
    if (serviceOwnership) {
      const ready = await safeReadSourceFile(rootReal, 'READY', 64);
      await verifyOwned(join(rootReal, 'READY'), false);
      if (ready.text.trim() !== commit) throw Error('Documentary snapshot was not verified');
      await verifyOwned(sourceRoot, true);
    }
  }
  const map = validateProjectMap(privateMap, notes, commit);
  if (policy.approved_commit !== commit || !/^[a-f0-9]{40}$/.test(policy.root_tree) ||
      !Array.isArray(policy.withheld_paths) || new Set(policy.withheld_paths).size !== policy.withheld_paths.length ||
      policy.withheld_paths.some(path => !notes.has(path))) throw Error('Invalid private snapshot MCP policy');
  // NRP-lite publication record, covered by the policy pin (owner records, reception, receipts).
  const nrp = validateNrpPolicy(policy.nrp);
  const withheld = new Set(policy.withheld_paths);
  const served = new Map();
  for (const [path, source] of notes) {
    if (withheld.has(path)) continue;
    if (serviceOwnership) {
      const segments = path.split('/');
      let directory = sourceRoot;
      for (const segment of segments.slice(0,-1)) {
        directory = join(directory, segment);
        await verifyOwned(directory, true);
      }
      await verifyOwned(join(sourceRoot, path), false);
    }
    const note = await readApprovedSource(sourceRoot, source);
    const {sha256, bytes} = projectSanitizedNote(note.text, {redactInfrastructure:false});
    served.set(path, {source, projection:{path, bytes, sha256}});
  }
  const reader = new HomeLocalReader({commit, served, sourceRoot, rootTree:policy.root_tree});
  Object.defineProperty(reader, 'nrp', {value:nrp, enumerable:false});
  const projectMap = {schema_version:map.schema_version, approved_commit:commit,
    projects:map.projects.map(project => ({...project, notes:project.notes.filter(path => served.has(path))}))};
  validateProjectMap(projectMap, reader.notes, commit);
  const capacity = {notes: notes.size, bytes: [...notes.values()].reduce((total, note) => total + note.bytes, 0)};
  return {reader, projectMap, capacity, nrp, assertPins: async () => {
    if (!pin) throw Error('Pinned documentary snapshot required');
    if (serviceOwnership) await verifyOwned(rootReal, true);
    await readMetadata();
  }};
}

export async function openHomeLocalVault(root, readerIds, options) {
  const {reader, projectMap} = await openHomeLocalVaultSnapshot(root, options);
  return new ApprovedVaultMemory(reader, {projectMap, readerIds});
}
