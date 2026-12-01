// Versioned schema for structured agent relay events. Validation only:
// the relay is NOT activated by this package (RELAY_EVENTS_ENABLED = false).
export const RELAY_EVENTS_ENABLED = false;
export const RELAY_EVENT_SCHEMA = 1;
const FIELDS = ['completed', 'decisions', 'next_actions', 'blockers', 'references'];
const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;

export function validateRelayEvent(ev) {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev) || ev.schema_version !== RELAY_EVENT_SCHEMA) throw Error('Invalid relay event schema');
  const allowed = new Set(['schema_version', 'project_id', 'provenance', 'supersedes', ...FIELDS]);
  if (Object.keys(ev).some(k => !allowed.has(k))) throw Error('Unknown relay event field');
  if (!/^[a-z0-9][a-z0-9_-]{1,48}$/.test(ev.project_id)) throw Error('Invalid project_id');
  const p = ev.provenance;
  if (!p || typeof p.agent !== 'string' || !p.agent || p.agent.length > 64 || !iso.test(p.at) || typeof p.source_ref !== 'string' || p.source_ref.length > 300) throw Error('Provenance (agent, at, source_ref) required');
  for (const f of FIELDS) {
    const v = ev[f] ?? [];
    if (!Array.isArray(v) || v.length > 50 || v.some(x => typeof x !== 'string' || !x.trim() || x.length > 500)) throw Error(`Invalid ${f}`);
  }
  if (ev.supersedes !== undefined && (!Array.isArray(ev.supersedes) || ev.supersedes.some(x => typeof x !== 'string'))) throw Error('Invalid supersedes');
  // Events are claims by an agent, stored as attested-by-agent, never as owner truth.
  return Object.freeze({...ev, trust: 'agent_claim'});
}
