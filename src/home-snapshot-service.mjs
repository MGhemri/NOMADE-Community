// Home documentary service with controlled snapshot refresh (OFF unless explicitly enabled).
//
// One GENERATION = reader + project map + Context index + pins + consent, opened and verified as a
// unit by `openGeneration(profile)` (in production: openHomeContextGateway). SnapshotHolder swaps the
// whole generation atomically; a request pins one generation from authentication to answer.
//
// A refresh is an OWNER ORDER, never discovered or pulled:
//   order = {schema_version, action, from_activation, to_activation, nonce, issued_at, expires_at}
// It is honoured only if (a) refresh is enabled, (b) the protected profile file ALREADY holds `to_activation`
// (the owner, not this process, changed it), (c) `from_activation` is what is served, (d) the nonce is new and the
// order unexpired, (e) the candidate opens and verifies in full. Consent is never carried over: the new
// generation exposes its own consent, so existing grants stop applying until the owner consents again.
//
// Durable state (private file, atomic) makes restarts deterministic and fail-closed:
//   {current, previous, pending, orders[]}. On start the protected profile must equal `current`
//   (or `pending.to` after an interrupted refresh, which is completed); anything else refuses to serve.
import {randomUUID} from 'node:crypto';
import {lstat, open, readFile, rename, unlink} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {problem} from './operation-journal.mjs';
import {SnapshotHolder} from './home-snapshot-holder.mjs';
import {assessSuccessor, durableConsent, durableGenerationConsent, perimeterDigest, readPerimeter} from './home-durable-consent.mjs';

const ORDER_KEYS = ['schema_version', 'action', 'from_activation', 'to_activation', 'nonce', 'issued_at', 'expires_at'];
const ACT = /^[a-f0-9]{32}$/, NONCE = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_ORDER_SECONDS = 3600, MAX_ORDERS = 100;
// `consent` is the EFFECTIVE consent of the generation (strict, or the durable one while it conforms to the approved perimeter).
const brief = (p, eff = {consent: p.consent, durable: false}) => ({activation: p.activation, commit: p.commit, consent: eff.consent, durable: eff.durable});
const pinOf = p => ({commit: p.commit, manifestSha256: p.manifestSha256, projectMapSha256: p.projectMapSha256, policySha256: p.policySha256});

async function readState(file) {
  let st;
  try { st = await lstat(file); } catch (e) { if (e.code === 'ENOENT') return null; throw Error('Refresh state unreadable'); }
  if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) || st.size > 65536 || (process.getuid && st.uid !== process.getuid())) throw Error('Refresh state not private');
  let data;
  try { data = JSON.parse(await readFile(file, 'utf8')); } catch { throw Error('Refresh state malformed'); }
  if (data?.schema_version !== 1 || !ACT.test(data.current?.activation) || !Array.isArray(data.orders)) throw Error('Refresh state malformed');
  return data;
}
async function writeState(file, data) {
  const tmp = join(dirname(file), `.state-${randomUUID()}.tmp`);
  const fh = await open(tmp, 'wx', 0o600);
  try { await fh.writeFile(JSON.stringify(data, null, 2) + '\n'); await fh.sync(); } finally { await fh.close(); }
  try { await rename(tmp, file); } catch (e) { await unlink(tmp).catch(() => {}); throw e; }
}

export class HomeSnapshotService {
  #readProfile; #open; #stateFile; #enabled; #now; #holder; #state; #profiles = new Map(); #handles = new WeakMap(); #specs; #busy = false;
  #durable = null; #nativeReports = null; #nativeAnchor = null; #perimeter = null; #effective = null;

  // `durable` (optional, strict mode when absent): {config: {anchor, version, reportsDirs}, cloud, descendant(anchor, commit) -> Promise<boolean>}
  constructor({readProfile, openGeneration, stateFile, enabled = false, now = () => new Date(), durable = null, nativeReports = null}) {
    if (durable && (typeof durable.descendant !== 'function' || !durable.config?.anchor)) throw Error('Invalid durable consent configuration');
    this.#durable = durable;
    if (nativeReports && (durable || typeof nativeReports.descendant !== 'function' || !nativeReports.clients)) throw Error('Invalid native report consent configuration');
    this.#nativeReports = nativeReports;
    if (typeof readProfile !== 'function' || typeof openGeneration !== 'function' || typeof stateFile !== 'string' || typeof enabled !== 'boolean') throw Error('Invalid snapshot service configuration');
    this.#readProfile = readProfile; this.#open = openGeneration; this.#stateFile = stateFile; this.#enabled = enabled; this.#now = now;
    this.#holder = new SnapshotHolder({
      enabled: true, now,
      // The holder never reads a directory itself: the candidate is the generation opened for the profile the owner placed.
      open: async (_root, {pin}) => {
        const profile = this.#profiles.get(pin.commit + pin.policySha256 + pin.manifestSha256);
        if (!profile) throw Error('No owner-approved profile for this pin');
        // `isRetired` lets a generation keep answering requests it already accepted once a newer one is current (never new ones).
        const gen = await this.#open(profile, {isRetired: () => this.#profile !== null && this.#profile.activation !== profile.activation});
        return {reader: {commit: gen.generation.commit, served: gen, nrp: gen.documentary?.reader?.nrp},
          projectMap: {approved_commit: gen.generation.commit}, assertPins: () => gen.assertPins()};
      },
      build: ({reader}) => reader.served
    });
  }

  // Effective consent of a generation: durable while it conforms to the approved perimeter, strict otherwise.
  async #effectiveFor(profile) {
    const strict = (reasons = []) => ({consent: profile.consent, consents: {
      chatgpt: profile.chatgptConsent, claude: profile.claudeConsent, antigravity: profile.antigravityConsent
    }, durable: false, reasons});
    const options = this.#durable ?? this.#nativeReports;
    if (!options) return strict();
    try {
      const candidate = await readPerimeter(profile.root, this.#durable?.config.reportsDirs, pinOf(profile));
      // The normal publication runner may add reports in projects already served.
      // A change to the document perimeter produces a different consent.
      const cfg = this.#durable?.config ?? {anchor:this.#nativeAnchor, version:'native-reports-v1', reportsDirs:candidate.reportsDirs};
      const descendant = profile.commit === cfg.anchor || await options.descendant(cfg.anchor, profile.commit) === true;
      const perimeter = this.#perimeter ?? candidate;
      const verdict = assessSuccessor({anchor: perimeter, candidate, reportsDirs: cfg.reportsDirs, descendant});
      if (!verdict.conforming) return strict(verdict.reasons);
      // One durable consent per reader identity (its own client, callback and activation); never shared across identities.
      const clients = {chatgpt: options.cloud, ...options.clients};
      const consents = {};
      for (const [who, strictConsent] of Object.entries(strict().consents)) {
        if (!strictConsent) continue;
        if (!clients[who]) return strict(['unverifiable']);
        consents[who] = durableConsent({cloud: clients[who], config: cfg, perimeter});
      }
      const consent = consents.chatgpt ?? durableGenerationConsent({config: cfg, perimeter});
      return {consent, consents, durable: true, reasons: []};
    } catch { return strict(['unverifiable']); }
  }

  async start({adopt, proposalConsent} = {}) {
    let profile;
    try { profile = await this.#readProfile(); } catch { throw Error('Protected documentary profile unavailable'); }
    if (!profile) throw Error('Documentary profile required');
    const state = await readState(this.#stateFile);
    let toServe = profile, next = {schema_version: 1, current: brief(profile), previous: null, pending: null, orders: []};
    if (state) {
      next = {...state};
      if (state.current.activation === profile.activation) { /* normal restart */ }
      else if (state.pending?.to === profile.activation && state.pending.from === state.current.activation) { next = {...state, previous: state.current, current: brief(profile), pending: null}; } // interrupted refresh: complete it
      else if (adopt === profile.activation) { next = {...state, previous: state.current, current: brief(profile), pending: null}; } // explicit owner adoption
      else throw Error('Documentary profile does not match the recorded served generation');
    }
    if (this.#durable) {
      const cfg = this.#durable.config;
      if (state?.durable) {
        // The approved perimeter is the one recorded when the owner anchored it; a different anchor or version refuses to serve.
        if (state.durable.anchor !== cfg.anchor || state.durable.version !== cfg.version || perimeterDigest(state.durable.perimeter) !== state.durable.perimeter_sha256) throw Error('Durable consent anchor does not match the recorded perimeter');
        this.#perimeter = state.durable.perimeter;
      } else {
        if (profile.commit !== cfg.anchor) throw Error('The first durable generation must be the approved anchor commit');
        this.#perimeter = await readPerimeter(profile.root, cfg.reportsDirs);
      }
      next = {...next, durable: {anchor: cfg.anchor, version: cfg.version, reports_dirs: cfg.reportsDirs, perimeter: this.#perimeter, perimeter_sha256: perimeterDigest(this.#perimeter)}};
    }
    if (this.#nativeReports) {
      this.#nativeAnchor = state?.native_report_anchor ?? profile.commit;
      if (!/^[a-f0-9]{40}$/.test(this.#nativeAnchor)) throw Error('Invalid native report consent anchor');
      next = {...next, native_report_anchor: this.#nativeAnchor};
    }
    this.#effective = await this.#effectiveFor(profile);
    next = {...next, current: brief(profile, this.#effective)};
    if (proposalConsent !== undefined) {
      if (proposalConsent !== state?.proposal_consent_anchor && proposalConsent !== this.#effective.consent &&
          !(this.#nativeReports && proposalConsent === profile.consent)) {
        throw Error('Home proposal consent does not match an approved documentary generation');
      }
      next.proposal_consent_anchor = proposalConsent;
    } else delete next.proposal_consent_anchor;
    this.#profiles.set(profile.commit + profile.policySha256 + profile.manifestSha256, profile);
    await this.#holder.init(null, pinOf(profile)).catch(cause => { throw Object.assign(Error('Documentary generation refused'), {cause}); });
    this.#state = next; this.#specs = JSON.stringify(this.#holderServed().toolSpecs); this.#profile = profile;
    await writeState(this.#stateFile, next);
    return {activation: profile.activation, commit: profile.commit};
  }
  #profile = null;

  // The holder's init() calls open with a pin; the service resolves it to the profile registered above.
  get toolSpecs() { return this.#holderServed().toolSpecs; }
  #holderServed() { return this.#holder.acquire().served; }

  // What makeLocalAuthorization (and the proposal profile) read on every consent check.
  consent() { return this.#effective?.consent; }
  // Consent of one reader identity ('chatgpt' | 'claude' | 'antigravity') for the generation being served; undefined if that identity is not configured.
  consentFor(who) {
    return this.#effective?.consents[who];
  }
  assessment() { return this.#effective ? {durable: this.#effective.durable, reasons: [...this.#effective.reasons]} : null; }
  current() { try { const h = this.#holder.acquire(); return {commit: h.commit, rootTree: h.served.generation.rootTree, generation: h.generation, receipts: h.receipts}; } catch { return null; } }

  // Read-only {reader, projectMap} of the generation being served now (owner web UI); null if unavailable.
  documentary() { try { return this.#holder.acquire().served.documentary ?? null; } catch { return null; } }

  facade() {
    const holder = this.#holder, handles = this.#handles;
    return {
      toolSpecs: this.#holderServed().toolSpecs,
      memory: {async call(actor, name, args) {
        const h = handles.get(actor);
        if (!h) throw problem(403, 'Request was not authenticated');
        return h.run(served => served.memory.call(actor, name, args));
      }},
      async authenticateRequest(req) {
        const h = holder.acquire();
        const actor = await h.served.authenticateRequest(req);
        if (!actor) return null;
        handles.set(actor, h);
        return actor;
      }
    };
  }

  async applyOrder(order) {
    if (!this.#enabled) throw problem(403, 'Snapshot refresh is disabled');
    if (this.#busy) throw problem(409, 'A refresh is already running');
    this.#busy = true;
    try {
      const o = this.#validOrder(order);
      const profile = await this.#readProfile().catch(() => null);
      if (!profile || profile.activation !== o.to_activation) throw problem(409, 'The protected profile does not hold the ordered activation');
      if (o.from_activation !== this.#profile.activation) throw problem(409, 'Order is not based on the served generation');
      if (profile.root === this.#profile.root) throw problem(409, 'A new private snapshot directory is required');
      // Intent first: a crash after the swap is completed on restart, never half-applied.
      const pending = {from: this.#state.current.activation, to: o.to_activation, nonce: o.nonce};
      await writeState(this.#stateFile, {...this.#state, pending});
      const key = profile.commit + profile.policySha256 + profile.manifestSha256;
      this.#profiles.set(key, profile);
      let swapped;
      const priorEffective = this.#effective;
      const nextEffective = await this.#effectiveFor(profile);
      // A generation outside the approved perimeter takes the strict consent BEFORE it is served: no instant of durable consent for it.
      if ((this.#durable || this.#nativeReports) && priorEffective.consent !== nextEffective.consent) this.#effective = nextEffective;
      try {
        swapped = await this.#holder.refresh({root: profile.root, expected: pinOf(profile), from: this.#profile.commit});
        if (JSON.stringify(this.#holderServed().toolSpecs) !== this.#specs) throw Error('Tool catalogue must not change on refresh');
      } catch (e) {
        if (this.#holder.current()?.commit === profile.commit) await this.#holder.rollback().catch(() => {});
        this.#profiles.delete(key);
        this.#effective = priorEffective;
        await writeState(this.#stateFile, {...this.#state, pending: null, orders: this.#keepOrders(o.nonce)});
        throw e;
      }
      const state = {...this.#state, previous: this.#state.current, current: brief(profile, nextEffective), pending: null, orders: this.#keepOrders(o.nonce)};
      try { await writeState(this.#stateFile, state); }
      catch (e) { this.#effective = priorEffective; await this.#holder.rollback().catch(() => {}); throw e; }
      this.#state = state; this.#profile = profile; this.#effective = nextEffective;
      return {generation: swapped.generation, activation: profile.activation, commit: profile.commit};
    } finally { this.#busy = false; }
  }

  async rollback({nonce, expected}) {
    if (!this.#enabled) throw problem(403, 'Snapshot refresh is disabled');
    if (!this.#state?.previous || !NONCE.test(nonce) || this.#state.orders.some(x => x.nonce === nonce)) throw problem(409, 'Nothing to roll back to, or order replayed');
    const profile = await this.#readProfile().catch(() => null);
    if (!profile || profile.activation !== this.#state.previous.activation || expected !== profile.activation) throw problem(409, 'The protected profile does not hold the previous activation');
    const eff = await this.#effectiveFor(profile);
    await this.#holder.rollback();
    const state = {...this.#state, previous: null, current: brief(profile, eff), pending: null, orders: this.#keepOrders(nonce)};
    await writeState(this.#stateFile, state);
    this.#state = state; this.#profile = profile; this.#effective = eff;
    return {activation: profile.activation, commit: profile.commit};
  }

  // Periodic check: the served generation must still match the protected profile and its pins, else stop serving.
  async verify() {
    const profile = await this.#readProfile().catch(() => null);
    if (!profile || profile.activation !== this.#profile.activation) { this.#holder.failClosed('protected profile changed without an order'); return false; }
    return this.#holder.verify();
  }
  #keepOrders(nonce) { return [...this.#state.orders, {nonce, at: this.#now().toISOString()}].slice(-MAX_ORDERS); }
  #validOrder(o) {
    if (!o || typeof o !== 'object' || Object.keys(o).sort().join() !== [...ORDER_KEYS].sort().join() || o.schema_version !== 1 || o.action !== 'refresh'
        || !ACT.test(o.from_activation) || !ACT.test(o.to_activation) || o.from_activation === o.to_activation || !NONCE.test(o.nonce)) throw problem(400, 'Invalid refresh order');
    const issued = Date.parse(o.issued_at), expires = Date.parse(o.expires_at), now = this.#now().getTime();
    if (!Number.isFinite(issued) || !Number.isFinite(expires) || expires <= now || issued > now + 60000 || expires - issued > MAX_ORDER_SECONDS * 1000) throw problem(409, 'Refresh order expired or invalid window');
    if (this.#state.orders.some(x => x.nonce === o.nonce)) throw problem(409, 'Refresh order already used');
    return o;
  }
}
