// Versioned source interface. The engine only ever indexes what a source
// returns, so withheld paths, ACL, redaction and pins stay the reader's job.
//   source.revision : string (commit / version id)
//   source.list()   : [{path, sha256, bytes}]
//   source.read(p)  : Promise<string>, verified text of an approved note

//
// options.binding(): optional string covering what the inventory alone cannot
// see (activation id, pins, policy/ACL version, projection version). When it
// changes, every view closes until a refresh, which then rebuilds in full.
export function fromSnapshotReader(reader, {binding} = {}) {
  if (binding !== undefined && typeof binding !== 'function') throw Error('binding must be a function');
  return {
    get revision() { return reader.commit; },
    ...(binding ? {binding: () => {
      const b = binding();
      if (typeof b !== 'string' || !b || b.length > 200) throw Object.assign(Error('Invalid source binding'), {status: 503, code: 'binding_invalid'});
      return b;
    }} : {}),
    list: () => reader.list().notes.map(({path, sha256, bytes}) => ({path, sha256, bytes})),
    async read(path) {
      const snapshot = await reader.snapshot();
      const {full} = await reader.readVerified(path, snapshot);
      return full;
    }
  };
}

// In-memory source for tests and benchmarks (fictional data only).
export function memorySource(files, revision = 'r1') {
  return makeMemorySource(new Map(Object.entries(files)), revision);
}

import {createHash} from 'node:crypto';
function makeMemorySource(map, revision) {
  const src = {
    revision,
    files: map,
    list: () => [...map].map(([path, text]) => ({path, sha256: createHash('sha256').update(text).digest('hex'), bytes: Buffer.byteLength(text)})),
    async read(path) { if (!map.has(path)) { const e = new Error('Note unavailable'); e.status = 404; throw e; } return map.get(path); },
    reads: 0
  };
  const read = src.read; src.read = async p => { src.reads++; return read(p); };
  return src;
}
