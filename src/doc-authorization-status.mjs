// Owner-controlled authorization state of depositing agents, read on EVERY check (no cache).
//
// OAuth revocation already stops a revoked grant at deposit time (each request is introspected).
// This registry is what the offline applicator consults, immediately before it writes, so a
// grant revoked after the export produces neither a note nor a relay line. It is a protected
// file the owner maintains (`setAgentState`), versioned and fail-closed:
//   - file missing, unreadable, malformed, too permissive, or agent absent  -> UNKNOWN -> throws
//   - state 'revoked'                                                        -> false
//   - state 'active' and the recorded client matches the expected identity   -> true
import {randomUUID} from 'node:crypto';
import {lstat, open, readFile, rename, unlink} from 'node:fs/promises';
import {dirname, join} from 'node:path';

const STATES = new Set(['active', 'revoked']);
export class AuthorizationUnknown extends Error { constructor(why) { super('Authorization status unknown: ' + why); this.code = 'AUTH_STATUS_UNKNOWN'; } }

async function readRegistry(file) {
  let st;
  try { st = await lstat(file); } catch { throw new AuthorizationUnknown('registry unavailable'); }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || (st.mode & 0o077) || st.size > 65536 || (process.getuid && st.uid !== process.getuid())) throw new AuthorizationUnknown('registry file not private');
  let data;
  try { data = JSON.parse(await readFile(file, 'utf8')); } catch { throw new AuthorizationUnknown('registry malformed'); }
  if (!data || data.schema_version !== 1 || !data.agents || typeof data.agents !== 'object' || Array.isArray(data.agents)) throw new AuthorizationUnknown('registry malformed');
  return data;
}

export function registryAuthorization({file, identities}) {
  if (typeof file !== 'string' || !identities) throw Error('Registry file and expected identities required');
  const isAgentActive = async agent => {
    const {agents} = await readRegistry(file);
    const entry = Object.hasOwn(agents, agent) ? agents[agent] : undefined;
    if (!entry || typeof entry !== 'object' || !STATES.has(entry.state)) throw new AuthorizationUnknown('agent not recorded');
    if (entry.state === 'revoked') return false;
    if (!Object.hasOwn(identities, agent) || entry.client_id !== identities[agent]) throw new AuthorizationUnknown('client mismatch');
    return true;
  };
  // Throwing flavour for request paths: anything but 'active' refuses.
  const requireActive = async agent => { if (!(await isAgentActive(agent))) throw Object.assign(Error('Agent authorization revoked'), {status: 403}); };
  return Object.freeze({isAgentActive, requireActive});
}

// Owner side: atomic, private, no read-modify-write race with a concurrent owner command thanks to rename.
export async function setAgentState({file, agent, clientId, state, now = () => new Date()}) {
  if (!STATES.has(state) || typeof agent !== 'string' || !/^[a-z0-9-]{3,64}$/.test(agent) || typeof clientId !== 'string') throw Error('Invalid authorization state');
  let data = {schema_version: 1, agents: {}};
  try { data = await readRegistry(file); } catch (e) { if (!(e instanceof AuthorizationUnknown) || !/unavailable/.test(e.message)) throw e; }
  data.agents[agent] = {state, client_id: clientId, updated_at: now().toISOString()};
  const tmp = join(dirname(file), `.registry-${randomUUID()}.tmp`);
  const fh = await open(tmp, 'wx', 0o600);
  try { await fh.writeFile(JSON.stringify(data, null, 2) + '\n'); await fh.sync(); } finally { await fh.close(); }
  try { await rename(tmp, file); } catch (e) { await unlink(tmp).catch(() => {}); throw e; }
}
