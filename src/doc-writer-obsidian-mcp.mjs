// Adapter: applicator writer contract -> local Obsidian MCP server (pinned reference 4a497d0).
//
// It REUSES the local server's own exclusive creation, global lock (heartbeat/TTL/PID),
// snapshots, transaction files and audit; nothing of that is re-implemented here and the
// reference is neither vendored nor modified. Only `obsidian_read_note` and
// `obsidian_create_note` are ever called: patch/append/write/restore/record_handoff are
// unreachable through this adapter. The server itself appends ONE relay line per
// creation, so the applicator never records a hand-off of its own.
//
// Phase: FICTIONAL VAULT ONLY. A root is accepted only if it carries the marker file
// `.nomade-fixture`, and the root is always passed explicitly (the server's discovery
// fallback, which contains a personal path, is never reachable).
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {isAbsolute, normalize} from 'node:path';
import {pathToFileURL} from 'node:url';
import {assertVaultAllowed} from './vault-authorization.mjs';

export const REFERENCE_COMMIT = '4a497d01beda7d59dc964fcf55fd6c950a71d316';
export const REFERENCE_SERVER_SHA256 = 'ba4e465677253439cc12a959cb8fcec56e13d5c9c6a8020a57a23360d3990d28';
export const FIXTURE_MARKER = '.nomade-fixture';
export const ALLOWED_TOOLS = Object.freeze(['obsidian_read_note', 'obsidian_create_note']);

const oneLine = v => String(v ?? '').replace(/[\r\n\0]+/g, ' ').trim().slice(0, 300);

// Load the exact reference file (pin verified) and return its `invoke`.
export async function loadReferenceInvoke(file) {
  if (!isAbsolute(file)) throw Error('Absolute path to the pinned reference server required');
  const bytes = await readFile(file);
  if (createHash('sha256').update(bytes).digest('hex') !== REFERENCE_SERVER_SHA256) throw Error('Local MCP reference does not match the pinned fingerprint');
  const mod = await import(pathToFileURL(file).href);
  if (typeof mod.invoke !== 'function') throw Error('Local MCP reference has no invoke');
  return mod.invoke;
}

export async function obsidianMcpWriter({invoke, root, agentName = 'nomade-doc-applier', vaultAuthorization = null}) {
  if (typeof invoke !== 'function' || !isAbsolute(root) || normalize(root) !== root) throw Error('Explicit absolute fixture root required');
  // Same rule as the runner: a fictional fixture, or the nominatively authorized vault (AUD-03).
  await assertVaultAllowed({vaultRoot: root, authorization: vaultAuthorization});
  const env = Object.freeze({OBSIDIAN_VAULT_PATH: root}); // nothing else: no discovery fallback
  const call = async (name, args) => {
    if (!ALLOWED_TOOLS.includes(name)) throw Error('Tool not allowed through the writer');
    const out = await invoke(name, args, env).then(data => ({data}), e => ({error: e}));
    if (out.error) { const e = Object.assign(Error(`${out.error.code ?? 'ERROR'}: ${out.error.message}`), {code: out.error.code, details: out.error.details}); throw e; }
    return out.data;
  };
  const blocked = e => ['PENDING_TRANSACTION', 'PARTIAL_COMMIT_REQUIRES_REVIEW', 'LOCK_TIMEOUT'].includes(e.code);
  return {
    async read(rel) {
      try { const note = await call('obsidian_read_note', {path: rel}); return {sha256: note.sha256}; }
      catch (e) { if (e.code === 'NOT_FOUND') return null; throw e; }
    },
    async createExclusive(rel, buffer, {provenance} = {}) {
      const content = buffer.toString('utf8');
      if (!Buffer.from(content, 'utf8').equals(buffer) || buffer.includes(0)) throw Error('Note must be UTF-8 text');
      // `agent_name` is a local, unauthenticated label: it names the applicator; the depositing agent is
      // recorded in the summary as a claim established by the owner-authenticated export.
      const summary = `Dépôt documentaire NOMADE ${oneLine(provenance?.proposal_id)} (agent_claim: ${oneLine(provenance?.agent)}; politique ${oneLine(provenance?.policy_version)})`;
      try {
        await call('obsidian_create_note', {path: rel, content, agent_name: agentName, change_summary: summary});
        return {created: true};
      } catch (e) {
        if (e.code === 'ALREADY_EXISTS') return {created: false};
        if (blocked(e)) throw Object.assign(e, {writerBlocked: true}); // never retried by guessing; needs reconciliation
        throw e;
      }
    },
    // The local server owns and removes its own temporaries; nothing here may delete files.
    async cleanTemp() {}
  };
}
