import {hostname} from 'node:os';
import {randomBytes} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

// Process lock for the documentary write loop. Unlike a bare `wx` file, a lock
// left by a killed process on this host is recovered (pid no longer alive).
const contains = (root, p) => { const r = path.relative(root, p); return r === '' || (!path.isAbsolute(r) && r !== '..' && !r.startsWith('..' + path.sep)); };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const locked = () => Object.assign(new Error('Documentary write loop already running'), {code: 'LOCKED'});

export async function assertDisjoint(...dirs) {
  const real = await Promise.all(dirs.map(d => fs.realpath(d).catch(() => path.resolve(d))));
  for (let i = 0; i < real.length; i++) for (let j = i + 1; j < real.length; j++)
    if (contains(real[i], real[j]) || contains(real[j], real[i])) throw Object.assign(new Error('Directories must not overlap'), {code: 'OVERLAP'});
}

export async function assertPrivateDir(dir) {
  const st = await fs.lstat(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw Object.assign(new Error('Private directory required'), {code: 'NOT_PRIVATE'});
  if (process.platform !== 'win32' && ((st.mode & 0o077) || (process.getuid && st.uid !== process.getuid())))
    throw Object.assign(new Error('Directory must be private to the current user'), {code: 'NOT_PRIVATE'});
}

export async function withDocLock(dir, fn) {
  await fs.mkdir(dir, {recursive: true, mode: 0o700});
  await assertPrivateDir(dir);
  const file = path.join(dir, '.doc.lock');
  const token = randomBytes(12).toString('hex');
  const mine = JSON.stringify({pid: process.pid, host: hostname(), token, at: new Date().toISOString()});
  for (let attempt = 0; ; attempt++) {
    try {
      const fh = await fs.open(file, 'wx', 0o600);
      try { await fh.writeFile(mine); await fh.sync(); } finally { await fh.close(); }
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let seen, st;
      try { st = await fs.lstat(file); seen = JSON.parse(await fs.readFile(file, 'utf8')); } catch { throw locked(); }
      if (attempt > 0 || seen.host !== hostname() || alive(seen.pid) || !st.isFile()) throw locked();
      const again = await fs.lstat(file).catch(() => null);
      if (!again || again.ino !== st.ino) throw locked();
      await fs.unlink(file).catch(() => {});
    }
  }
  try { return await fn(); }
  finally {
    try { if (JSON.parse(await fs.readFile(file, 'utf8')).token === token) await fs.unlink(file); } catch { /* lock already gone */ }
  }
}
