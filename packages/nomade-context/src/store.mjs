// Atomic persistence of the derived index. The index is sensitive (it holds
// note text) and rebuildable: a corrupted, foreign, oversized or unsafely
// stored file is refused, never "repaired".
import {createHash, randomBytes} from 'node:crypto';
import {lstat, open, rename, rm} from 'node:fs/promises';
import {basename, dirname, isAbsolute, join} from 'node:path';

export const INDEX_SCHEMA = 1;
const sum = s => createHash('sha256').update(s).digest('hex');

export class CorruptIndexError extends Error {
  constructor(reason) { super('Context index unusable: ' + reason); this.status = 503; this.code = 'index_corrupt'; }
}
const unsafe = why => Object.assign(new Error('Unsafe index storage: ' + why), {status: 503, code: 'index_storage'});

// One file per profile/activation: `index-<sha16(scope)>.json` in a private directory.
export function storeFor(directory, scope, options) {
  return new FileIndexStore(join(directory, `index-${sum('scope:' + scope).slice(0, 16)}.json`), options);
}

export class FileIndexStore {
  constructor(file, {maxBytes = 64 * 1024 * 1024} = {}) {
    if (typeof file !== 'string' || !isAbsolute(file)) throw Error('Absolute index path required');
    this.file = file; this.dir = dirname(file); this.maxBytes = maxBytes;
  }

  async #checkDir() {
    const st = await lstat(this.dir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw unsafe('directory is a link or not a directory');
    if (process.platform !== 'win32' && (st.mode & 0o077)) throw unsafe('directory must be private (0700)');
    if (process.getuid && st.uid !== process.getuid()) throw unsafe('directory owned by another account');
  }

  async load() {
    await this.#checkDir();
    let st;
    try { st = await lstat(this.file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) throw unsafe('index file is a link or not a regular file');
    if (process.platform !== 'win32' && (st.mode & 0o077)) throw unsafe('index file must be private (0600)');
    if (process.getuid && st.uid !== process.getuid()) throw unsafe('index file owned by another account');
    if (st.size > this.maxBytes) throw new CorruptIndexError('too large'); // checked before reading
    const fh = await open(this.file, 'r');
    let raw;
    try {
      const buf = Buffer.alloc(st.size);
      const {bytesRead} = await fh.read(buf, 0, st.size, 0);
      if (bytesRead !== st.size) throw new CorruptIndexError('short read');
      raw = buf.toString('utf8');
    } finally { await fh.close(); }
    let env;
    try { env = JSON.parse(raw); } catch { throw new CorruptIndexError('invalid JSON'); }
    if (!env || env.schema !== INDEX_SCHEMA || typeof env.state !== 'string' || env.checksum !== sum(env.state)) throw new CorruptIndexError('checksum or schema mismatch');
    try { return JSON.parse(env.state); } catch { throw new CorruptIndexError('invalid state'); }
  }

  // exclusive temp file + fsync + rename + directory fsync: a crash leaves
  // either the old or the new revision, never a mix.
  async save(state) {
    await this.#checkDir();
    const s = JSON.stringify(state);
    const body = JSON.stringify({schema: INDEX_SCHEMA, checksum: sum(s), state: s});
    if (Buffer.byteLength(body) > this.maxBytes) throw unsafe('index exceeds size limit'); // checked before writing
    try { const cur = await lstat(this.file); if (cur.isSymbolicLink() || !cur.isFile()) throw unsafe('index file is a link'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const tmp = join(this.dir, `.${basename(this.file)}.${randomBytes(6).toString('hex')}.tmp`);
    const fh = await open(tmp, 'wx', 0o600);
    try { await fh.writeFile(body); await fh.sync(); } catch (e) { await fh.close(); await rm(tmp, {force: true}); throw e; }
    await fh.close();
    await rename(tmp, this.file);
    try { const d = await open(this.dir, 'r'); try { await d.sync(); } finally { await d.close(); } } catch { /* directory fsync unsupported (e.g. Windows) */ }
    return Buffer.byteLength(body);
  }

  async discard() { await this.#checkDir(); await rm(this.file, {force: true}); }
}
