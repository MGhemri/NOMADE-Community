// Controlled refresh of the pinned documentary snapshot WITHOUT restarting Home.
//
// DISABLED by default and not wired to any live service: it is a pure holder to be
// plugged in only after owner validation. A refresh is a single explicit,
// owner-supplied order (`expected` = exact revision + the three metadata pins);
// nothing is discovered, scanned or pulled. The candidate is opened and verified in
// full BEFORE it can be seen by anyone; any failure leaves the current generation
// untouched (fail-closed). Each request pins ONE generation for its whole life, so a
// swap never mixes notes, index and project map from two snapshots.
import {problem} from './operation-journal.mjs';

const SHA = /^[a-f0-9]{64}$/, COMMIT = /^[a-f0-9]{40}$/;
const PIN_KEYS = ['commit', 'manifestSha256', 'projectMapSha256', 'policySha256'];

export function validateExpectedPin(pin) {
  if (!pin || typeof pin !== 'object' || Object.keys(pin).sort().join() !== [...PIN_KEYS].sort().join()
      || !COMMIT.test(pin.commit) || !SHA.test(pin.manifestSha256) || !SHA.test(pin.projectMapSha256) || !SHA.test(pin.policySha256))
    throw Error('Explicit documentary pin required');
  return Object.freeze({...pin});
}

export class SnapshotHolder {
  #open; #build; #enabled; #now; #gen = null; #previous = null; #seq = 0; #busy = false; #log = []; #maxHistory;

  // open(root, {pin}) -> {reader, projectMap, assertPins}   (openHomeLocalVaultSnapshot)
  // build({reader, projectMap, pin}) -> the served object (e.g. an ApprovedVaultMemory + index); optional
  constructor({open, build = ({reader, projectMap}) => ({reader, projectMap}), enabled = false, now = () => new Date(), maxHistory = 50}) {
    if (typeof open !== 'function' || typeof build !== 'function' || typeof enabled !== 'boolean') throw Error('Invalid holder configuration');
    this.#open = open; this.#build = build; this.#enabled = enabled; this.#now = now; this.#maxHistory = maxHistory;
  }

  async #load(root, pinInput) {
    const pin = validateExpectedPin(pinInput);
    const snap = await this.#open(root, {pin});
    await snap.assertPins();
    if (snap.reader.commit !== pin.commit) throw Error('Snapshot revision does not match the expected pin');
    const served = await this.#build({reader: snap.reader, projectMap: snap.projectMap, pin});
    return Object.freeze({id: ++this.#seq, pin, root, served, snap, load: {n: 0}});
  }

  // Initial generation (what the service started with). Allowed even when refresh is off.
  async init(root, pin) {
    if (this.#gen) throw Error('Already initialized');
    this.#gen = await this.#load(root, pin);
    this.#record('init', this.#gen);
    return this.#gen.id;
  }

  // Run one request on a single generation. The generation cannot change under it.
  async withGeneration(fn) {
    const gen = this.#gen;
    if (!gen) throw problem(503, 'Documentary snapshot unavailable');
    gen.load.n++;
    try { return await fn(gen.served, {generation: gen.id, commit: gen.pin.commit}); }
    finally { gen.load.n--; }
  }

  // Pin ONE generation for a whole request: the handle keeps serving that generation even if a refresh lands meanwhile.
  acquire() {
    const gen = this.#gen;
    if (!gen) throw problem(503, 'Documentary snapshot unavailable');
    return Object.freeze({
      generation: gen.id, commit: gen.pin.commit, served: gen.served,
      // Deposit receipts published with THIS generation (pinned policy), for the proposal surface.
      receipts: gen.snap.reader?.nrp?.receipts ?? null,
      async run(fn) { gen.load.n++; try { return await fn(gen.served, {generation: gen.id, commit: gen.pin.commit}); } finally { gen.load.n--; } }
    });
  }

  isCurrent(generation) { return this.#gen?.id === generation; }
  current() { return this.#gen && {generation: this.#gen.id, commit: this.#gen.pin.commit, pin: this.#gen.pin}; }
  inflight() { return (this.#gen?.load.n ?? 0) + (this.#previous?.load.n ?? 0); }
  history() { return this.#log.map(e => ({...e})); }

  async refresh({root, expected, from}) {
    if (!this.#enabled) throw problem(403, 'Snapshot refresh is disabled');
    if (!this.#gen) throw Error('Not initialized');
    if (this.#busy) throw problem(409, 'A refresh is already running');
    this.#busy = true;
    try {
      const pin = validateExpectedPin(expected);
      if (from !== this.#gen.pin.commit) throw problem(409, 'Refresh is not based on the current revision');
      if (pin.commit === this.#gen.pin.commit) throw problem(409, 'No new revision');
      if (root === this.#gen.root) throw problem(409, 'A new private snapshot directory is required');
      let candidate;
      try { candidate = await this.#load(root, pin); }
      catch (e) { this.#record('refused', {id: null, pin}, e.message); throw e; }
      const old = this.#gen;
      this.#previous = old;
      this.#gen = candidate; // single reference swap: no request ever sees a half-state
      this.#record('refreshed', candidate);
      return {generation: candidate.id, commit: pin.commit, previous: old.id};
    } finally { this.#busy = false; }
  }

  // Back to the previous generation, re-verified first; the failed one is not kept.
  async rollback() {
    if (!this.#enabled) throw problem(403, 'Snapshot refresh is disabled');
    const prev = this.#previous;
    if (!prev) throw problem(409, 'Nothing to roll back to');
    await prev.snap.assertPins();
    const bad = this.#gen;
    this.#gen = prev; this.#previous = null;
    this.#record('rolled_back', prev, `from generation ${bad.id}`);
    return {generation: prev.id, commit: prev.pin.commit};
  }

  // Stop serving immediately (owner-visible in history); a new init is required.
  failClosed(reason) { const gen = this.#gen; this.#gen = null; this.#previous = null; if (gen) this.#record('failed_closed', gen, reason); }

  // Periodic integrity check of what is being served; on drift, fail closed.
  async verify() {
    const gen = this.#gen;
    try { await gen.snap.assertPins(); return true; }
    catch (e) { this.#gen = null; this.#record('failed_closed', gen, e.message); return false; }
  }

  #record(event, gen, detail) {
    this.#log.push({event, at: this.#now().toISOString(), generation: gen.id, commit: gen.pin?.commit, ...(detail ? {detail} : {})});
    if (this.#log.length > this.#maxHistory) this.#log.shift();
  }
}
