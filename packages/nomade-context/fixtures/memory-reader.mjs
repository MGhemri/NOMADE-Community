// In-memory approved-vault reader for tests and benchmarks (fictional data only).
// Reuses the release ApprovedVaultReader: same manifest validation, paging and
// read() path. Only the GitHub transport (snapshot/readVerified) is replaced.
import {createHash} from 'node:crypto';
import {ApprovedVaultReader} from '../../../src/approved-vault-reader.mjs';

const sha = s => createHash('sha256').update(s).digest('hex');
const offline = async () => { throw Error('No network access for the in-memory reader'); };

export class MemoryVaultReader extends ApprovedVaultReader {
  constructor(files, commit) {
    super({manifest: {commit, notes: Object.entries(files).map(([path, t]) => ({path, sha256: sha(t), bytes: Buffer.byteLength(t)}))},
      tokenProvider: {getToken: offline}, fetchImpl: offline});
    this.files = files;
  }
  async snapshot() { return {rootTree: 'e'.repeat(40)}; }
  async readVerified(path) {
    const full = this.files[path];
    return {raw: Buffer.from(full), full, n: this.notes.get(path), entry: {sha: 'b'.repeat(40)}, provenance: {}};
  }
}
