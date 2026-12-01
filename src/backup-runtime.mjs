import {createHash} from 'node:crypto';
import {lstat, mkdir, readFile, readdir, realpath, writeFile} from 'node:fs/promises';
import {basename, dirname, isAbsolute, join, relative, sep} from 'node:path';
import {openHomeLocalVaultSnapshot} from './home-local-vault.mjs';

const directoryNames = ['runner', 'applicator', 'refresh', 'generations'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const below = (parent, child) => {
  const path = relative(parent, child);
  return path && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
};
const json = async file => JSON.parse(await readFile(file, 'utf8'));

async function exactPath(path, directory) {
  if (typeof path !== 'string' || !isAbsolute(path) || await realpath(path) !== path) {
    throw Error('Backup runtime paths must be absolute and canonical');
  }
  const info = await lstat(path);
  if (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) throw Error('Invalid backup runtime path');
  return path;
}

export async function runtimePaths(input) {
  if (!input || typeof input !== 'object' || Object.keys(input).sort().join() !== [...directoryNames, 'profile'].sort().join()) {
    throw Error('A complete runtime backup requires runner, applicator, refresh, generations and profile');
  }
  const directories = await Promise.all(directoryNames.map(key => exactPath(input[key], true)));
  const profile = await exactPath(input.profile, false);
  const paths = [...directories, profile];
  if (paths.some((a, i) => paths.slice(i + 1).some(b => a === b || below(a, b) || below(b, a)))) {
    throw Error('Runtime backup inputs must be separate');
  }
  return Object.fromEntries([...directoryNames.map((key, i) => [key, directories[i]]), ['profile', profile]]);
}

async function captureTree(root, relativeName, visit) {
  const entries = await readdir(root, {withFileTypes: true});
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.doc.lock') continue; // The process lock is recreated on the replacement machine.
    if (!/^[^/\\\x00-\x1f\x7f]+$/.test(entry.name)) throw Error('Invalid runtime archive entry name');
    const source = join(root, entry.name), target = relativeName + '/' + entry.name;
    if (entry.isDirectory()) await captureTree(source, target, visit);
    else {
      const info = await lstat(source);
      if (!info.isFile() || info.nlink !== 1) throw Error('Runtime backup inputs must be regular files');
      await visit(target, await readFile(source));
    }
  }
}

// The runner lock is held through both captures and the database dump. Snapshot pins independently
// detect a profile or projection that cannot be used after restoration.
export async function captureRuntime(paths, output = null) {
  const files = Object.create(null);
  const visit = async (relativeName, bytes) => {
    files[relativeName] = hash(bytes);
    if (output) {
      const target = join(output, relativeName);
      await mkdir(dirname(target), {mode: 0o700, recursive: true});
      await writeFile(target, bytes, {mode: 0o600, flag: 'wx'});
    }
  };
  for (const name of directoryNames) {
    if (output) await mkdir(join(output, 'runtime', name), {recursive: true, mode: 0o700});
    await captureTree(paths[name], 'runtime/' + name, visit);
  }
  const raw = await readFile(paths.profile);
  const profile = JSON.parse(raw);
  if (typeof profile.root !== 'string' || dirname(profile.root) !== paths.generations || basename(profile.root) !== profile.commit) {
    throw Error('The served projection is outside the backed-up generations');
  }
  await verifyRuntimeProjection(paths.generations, paths.refresh, profile);
  await visit('runtime/documentary.json', raw);
  return {files, commit: profile.commit, activation: profile.activation};
}

async function verifyRuntimeProjection(generations, refresh, profile) {
  if (!/^[a-f0-9]{40}$/.test(profile.commit) || !/^[a-f0-9]{32}$/.test(profile.activation)) {
    throw Error('Invalid backed-up documentary profile');
  }
  const refreshState = await json(join(refresh, 'refresh-state.json')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (refreshState && (refreshState.pending || refreshState.current?.commit !== profile.commit ||
      refreshState.current?.activation !== profile.activation)) throw Error('Documentary activation is in progress');
  const root = join(generations, profile.commit);
  const projection = await openHomeLocalVaultSnapshot(root, {pin: profile});
  await projection.assertPins();
  if ((await readFile(join(root, 'READY'), 'utf8')).trim() !== profile.commit) throw Error('Documentary projection has no valid ready marker');
}

export async function verifyRestoredRuntime(directory, manifest) {
  const profile = await json(join(directory, 'runtime', 'documentary.json'));
  if (profile.commit !== manifest.runtime.commit || profile.activation !== manifest.runtime.activation) throw Error('Runtime manifest and profile differ');
  await verifyRuntimeProjection(join(directory, 'runtime', 'generations'), join(directory, 'runtime', 'refresh'), profile);
}
