import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

// Append-only, hash-chained event journal for the documentary write loop.
// Events never carry note content, only identifiers and hashes. A separate
// anchor file (seq + hash of the last event, replaced atomically) detects
// truncation and rollback of the chain; put it on a different path or device
// with `anchorFile` to resist an attacker who can rewrite the whole state dir.
// Callers hold the documentary lock, so appends are serialized.
export const EVENT_TYPES = Object.freeze(['deposited', 'accepted', 'apply_started', 'applied', 'duplicate', 'needs_review', 'rejected',
  'conflict', 'owner_approved', 'owner_rejected', 'recovered', 'revoked_during_apply', 'published', 'activating', 'activated', 'rolled_back', 'cycle_started', 'cycle_completed', 'cycle_failed', 'owner_grant_revoked']);
const hash = s => createHash('sha256').update(s).digest('hex');
const GENESIS = '0'.repeat(64);
const corrupt = why => Object.assign(new Error('Journal integrity failure: ' + why), {code: 'JOURNAL_CORRUPT'});

export class DocJournal {
  constructor(dir, {now = () => new Date(), anchorFile = path.join(dir, 'journal.anchor')} = {}) {
    this.file = path.join(dir, 'journal.jsonl'); this.anchorFile = anchorFile; this.now = now;
  }

  async read() {
    let raw;
    try {
      const st = await fs.lstat(this.file);
      if (!st.isFile() || st.nlink !== 1 || (process.platform !== 'win32' && (st.mode & 0o077))) throw corrupt('unsafe journal file');
      raw = await fs.readFile(this.file, 'utf8');
    } catch (e) { if (e.code === 'ENOENT') raw = null; else throw e; }
    const events = (raw ?? '').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { throw corrupt('unreadable line'); } });
    let prev = GENESIS;
    events.forEach((e, i) => {
      const {hash: h, ...body} = e;
      if (e.seq !== i + 1 || e.prev !== prev || h !== hash(JSON.stringify(body))) throw corrupt('chain broken at ' + (i + 1));
      prev = h;
    });
    let anchor = null;
    try { anchor = JSON.parse(await fs.readFile(this.anchorFile, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw corrupt('unreadable anchor'); }
    if (!anchor) { if (events.length) throw corrupt('anchor missing'); return events; }
    if (anchor.seq > events.length) throw corrupt('journal truncated');
    if (anchor.seq < events.length - 1 || (anchor.seq > 0 && events[anchor.seq - 1].hash !== anchor.hash)) throw corrupt('anchor mismatch');
    return events;
  }

  async append(type, fields = {}) {
    if (!EVENT_TYPES.includes(type)) throw Error('Unknown journal event');
    const events = await this.read();
    const body = {seq: events.length + 1, prev: events.at(-1)?.hash ?? GENESIS, ts: this.now().toISOString(), type, ...fields};
    const event = {...body, hash: hash(JSON.stringify(body))};
    const fh = await fs.open(this.file, 'a', 0o600);
    try { await fh.writeFile(JSON.stringify(event) + '\n'); await fh.sync(); } finally { await fh.close(); }
    const tmp = this.anchorFile + '.tmp';
    const af = await fs.open(tmp, 'w', 0o600);
    try { await af.writeFile(JSON.stringify({seq: event.seq, hash: event.hash})); await af.sync(); } finally { await af.close(); }
    await fs.rename(tmp, this.anchorFile);
    return event;
  }

  static byProposal(events) {
    const map = new Map();
    for (const e of events) if (e.proposal_id) { const h = map.get(e.proposal_id) ?? []; h.push(e); map.set(e.proposal_id, h); }
    return map;
  }
}
