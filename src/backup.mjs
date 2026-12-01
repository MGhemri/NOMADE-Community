// Encrypted, verifiable backups of a NOMADE installation and isolated restore (AUD-30).
// One archive = tar of {manifest.json, database.sql, vault.bundle, config/*} encrypted with
// AES-256-GCM under a 32-byte key file the owner keeps (ideally away from this machine).
// The Context index is not saved: it is derived and rebuilt from the vault.
// Restore NEVER touches the live installation: it extracts into a new directory and can
// load the database dump into a NEW, empty database for verification or replacement.
import {execFile} from 'node:child_process';
import {createCipheriv, createDecipheriv, createHash, randomBytes} from 'node:crypto';
import {copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile, rename} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, isAbsolute, join} from 'node:path';
import {promisify} from 'node:util';
import {captureRuntime, runtimePaths, verifyRestoredRuntime} from './backup-runtime.mjs';
import {assertDisjoint, withDocLock} from './doc-lock.mjs';

const run = promisify(execFile);
const MAGIC = Buffer.from('NOMADEB1');
const sha = b => createHash('sha256').update(b).digest('hex');
const NAME = /^nomade-backup-\d{8}T\d{6}Z\.nbk$/;

export async function readBackupKey(file) {
  const key = await readFile(file);
  const info = await stat(file);
  if (key.length !== 32) throw Error('Backup key must be exactly 32 bytes');
  if (info.mode & 0o077) throw Error('Backup key file must be private (0600)');
  return key;
}

export function encryptArchive(plain, key) {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(MAGIC);
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([MAGIC, iv, body, c.getAuthTag()]);
}

export function decryptArchive(data, key) {
  if (data.length < 8 + 12 + 16 || !data.subarray(0, 8).equals(MAGIC)) throw Error('Not a NOMADE backup');
  const d = createDecipheriv('aes-256-gcm', key, data.subarray(8, 20));
  d.setAAD(MAGIC);
  d.setAuthTag(data.subarray(data.length - 16));
  try { return Buffer.concat([d.update(data.subarray(20, data.length - 16)), d.final()]); }
  catch { throw Error('Backup authentication failed: wrong key or altered archive'); }
}

const dbArgs = u => ['--host=' + u.hostname, '--port=' + (u.port || 3306), '--user=' + decodeURIComponent(u.username)];
const dbEnv = u => ({...process.env, MYSQL_PWD: decodeURIComponent(u.password)});

// db: mariadb://user:password@host:port/database (an account allowed to read the schema).
export async function createBackup({dbUrl, vault, configFiles = [], key, outDir, copyTo = null, runtime = null, retain = 14, now = () => new Date()}) {
  const paths = runtime ? await runtimePaths(runtime) : null;
  if (paths) {
    if (!copyTo || !isAbsolute(copyTo) || !(await stat(copyTo)).isDirectory()) throw Error('Full backups require an existing external copy directory');
    await assertDisjoint(vault, outDir, copyTo, ...Object.values(paths));
    // Check the canonical destination so an alias cannot make the off-machine copy the primary archive.
    copyTo = await realpath(copyTo);
    return withDocLock(paths.runner, () => createBackupArchive({dbUrl, vault, configFiles, key, outDir, copyTo, paths, retain, now}));
  }
  return createBackupArchive({dbUrl, vault, configFiles, key, outDir, copyTo, paths, retain, now});
}

async function createBackupArchive({dbUrl, vault, configFiles, key, outDir, copyTo, paths, retain, now}) {
  if (!Number.isSafeInteger(retain) || retain < 1 || retain > 365) throw Error('Invalid retention');
  if (new Set(configFiles.map(file => basename(file))).size !== configFiles.length) throw Error('Config backup basenames must be unique');
  const u = new URL(dbUrl);
  const work = await mkdtemp(join(tmpdir(), 'nomade-backup-'));
  const git = async (...args) => (await run('git', ['-C', vault, ...args])).stdout.trim();
  const head = () => git('rev-parse', 'HEAD');
  const checkClean = async () => {
    if (await git('status', '--porcelain', '--untracked-files=all')) throw Error('Commit or remove local vault changes before a full backup');
  };
  try {
    if (paths) await checkClean();
    const startHead = await head();
    const captured = paths ? await captureRuntime(paths, work) : null;
    if (captured) await git('merge-base', '--is-ancestor', captured.commit, startHead);
    await mkdir(join(work, 'config'), {mode: 0o700});
    for (const f of configFiles) await copyFile(f, join(work, 'config', basename(f)));
    const db = (await run('mariadb-dump', [...dbArgs(u), '--single-transaction', '--skip-dump-date', '--no-tablespaces', decodeURIComponent(u.pathname.slice(1))],
      {env: dbEnv(u), maxBuffer: 512 * 1024 * 1024})).stdout;
    await writeFile(join(work, 'database.sql'), db, {mode: 0o600});
    await git('bundle', 'create', join(work, 'vault.bundle'), '--all');
    const bundledHead = await git('bundle', 'list-heads', join(work, 'vault.bundle'), 'HEAD');
    if (bundledHead !== startHead + ' HEAD' || await head() !== startHead) throw Error('Vault HEAD changed during backup; retry in a controlled window');
    const files = {...captured?.files};
    for (const f of ['database.sql', 'vault.bundle', ...configFiles.map(f => 'config/' + basename(f))]) files[f] = sha(await readFile(join(work, f)));
    if (paths) {
      const final = await captureRuntime(paths);
      await checkClean();
      if (await head() !== startHead || JSON.stringify(final) !== JSON.stringify(captured) ||
          !(await Promise.all(configFiles.map(async file => sha(await readFile(file)) === files['config/' + basename(file)]))).every(Boolean)) {
        throw Error('NOMADE state changed during backup; retry in a controlled window');
      }
    }
    const manifest = {format: paths ? 2 : 1, created_at: now().toISOString(), vault_head: startHead, files,
      ...(captured ? {runtime: {commit: captured.commit, activation: captured.activation, ignored_vault_files: 'excluded'}} : {})};
    await writeFile(join(work, 'manifest.json'), JSON.stringify(manifest, null, 1) + '\n');
    const tar = (await run('tar', ['-C', work, '-cf', '-', '.'], {encoding: 'buffer', maxBuffer: 1024 * 1024 * 1024})).stdout;
    const name = 'nomade-backup-' + manifest.created_at.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z') + '.nbk';
    await mkdir(outDir, {recursive: true, mode: 0o700});
    const box = encryptArchive(tar, key);
    const tmp = join(outDir, '.' + name + '-' + randomBytes(6).toString('hex') + '.tmp');
    const file = join(outDir, name);
    await writeFile(tmp, box, {mode: 0o600, flag: 'wx'});
    try { await rename(tmp, file); } finally { await rm(tmp, {force: true}); }
    // Verify the copy before retention; never count a partial or changed remote file.
    let copyVerified = false;
    if (copyTo) {
      if (!paths) await mkdir(copyTo, {recursive: true, mode: 0o700});
      const copyTmp = join(copyTo, basename(tmp));
      try {
        await copyFile(file, copyTmp);
        if (sha(await readFile(copyTmp)) !== sha(box)) throw Error('External backup copy failed verification');
        await rename(copyTmp, join(copyTo, name));
        copyVerified = true;
      } finally { await rm(copyTmp, {force: true}); }
    }
    for (const dir of [outDir, ...(copyTo ? [copyTo] : [])]) {
      const all = (await readdir(dir)).filter(n => NAME.test(n)).sort();
      for (const old of all.slice(0, Math.max(0, all.length - retain))) await rm(join(dir, old));
    }
    return {file, manifest, copyVerified};
  } finally { await rm(work, {recursive: true, force: true}); }
}

// Extracts into a NEW directory, verifies every file against the manifest, rebuilds the
// vault from the bundle, and optionally loads the dump into a NEW, empty database.
export async function restoreBackup({file, key, intoDir, dbUrl = null}) {
  const exists = await readdir(intoDir).then(l => l.length > 0, () => false);
  if (exists) throw Error('Restore target must be a new or empty directory');
  await mkdir(intoDir, {recursive: true, mode: 0o700});
  const tar = decryptArchive(await readFile(file), key);
  const t = join(intoDir, '.archive.tar');
  await writeFile(t, tar, {mode: 0o600});
  try { await run('tar', ['-C', intoDir, '-xf', t, '--no-same-owner', '--no-overwrite-dir']); } finally { await rm(t, {force: true}); }
  const manifest = JSON.parse(await readFile(join(intoDir, 'manifest.json'), 'utf8'));
  if (![1, 2].includes(manifest.format) || !/^[a-f0-9]{40}$/.test(manifest.vault_head)) throw Error('Invalid backup manifest');
  for (const [f, h] of Object.entries(manifest.files)) {
    const parts = f.split('/');
    if (f.includes('\\') || parts.some(p => !p || p === '..' || p === '.') || !/^[a-f0-9]{64}$/.test(h) ||
        sha(await readFile(join(intoDir, f))) !== h) throw Error('Backup content mismatch');
  }
  if (manifest.format === 2) await verifyRestoredRuntime(intoDir, manifest);
  await run('git', ['clone', '-q', join(intoDir, 'vault.bundle'), join(intoDir, 'vault')]);
  const head = (await run('git', ['-C', join(intoDir, 'vault'), 'rev-parse', 'HEAD'])).stdout.trim();
  if (head !== manifest.vault_head) throw Error('Restored vault head differs from the backup manifest');
  if (dbUrl) {
    const u = new URL(dbUrl), name = decodeURIComponent(u.pathname.slice(1));
    const tables = (await run('mariadb', [...dbArgs(u), '-N', '-e', 'SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE()', name], {env: dbEnv(u)})).stdout.trim();
    if (tables !== '0') throw Error('Restore database must be new and empty');
    await run('sh', ['-c', 'exec mariadb "$@" < "$DUMP"', 'mariadb', ...dbArgs(u), name], {env: {...dbEnv(u), DUMP: join(intoDir, 'database.sql')}});
  }
  return {manifest, vault: join(intoDir, 'vault')};
}
