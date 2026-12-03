// Transparent OAuth sessions for Home readers (D8, AUD-35): opt-in per reader client, bounded.
// config.sessionRefresh is absent/false (no refresh token, one connection per hour), or
//   {"chatgpt"|"claude"|"antigravity": {"chainSeconds": n, "idleSeconds": n}}
// for configured readers only. Proposal (write) identities never get a refresh token: every
// deposit identity keeps its short session. Bounds and read-only checks: refresh-policy.mjs.
import {MAX_CHAIN_SECONDS, MIN_POLICY_SECONDS} from './refresh-policy.mjs';

// Default written by nomade-init for new installations (revocable, editable).
export const HOME_SESSION_DEFAULT = Object.freeze({chainSeconds: 14 * 86400, idleSeconds: 7 * 86400});
export const HOME_MEMORY_SESSION = Object.freeze({rolling: true, idleSeconds: 90 * 86400, requireOfflineAccess: false});

export function homeMemoryAuthorizationScopes(enabled, scopes) {
  return enabled ? [...scopes, 'openid', 'offline_access'] : scopes;
}

export function homeReaderAuthorizationScopes(policy, clientId) {
  return Object.hasOwn(policy ?? {}, clientId) ? ['mcp:read', 'openid', 'offline_access'] : ['mcp:read'];
}

export function parseHomeSessionRefresh(value, readers) {
  if (value === undefined || value === false) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) throw Error('Invalid Home session refresh configuration');
  const out = {};
  for (const [agent, policy] of Object.entries(value)) {
    const client = Object.hasOwn(readers, agent) ? readers[agent] : null;
    if (!client) throw Error('Session refresh requires a configured reader: ' + String(agent).slice(0, 32));
    if (!policy || typeof policy !== 'object' || Array.isArray(policy) || Object.keys(policy).some(k => k !== 'chainSeconds' && k !== 'idleSeconds')) throw Error('Invalid Home session refresh configuration');
    const {chainSeconds, idleSeconds} = policy;
    if (![chainSeconds, idleSeconds].every(Number.isSafeInteger) || idleSeconds < MIN_POLICY_SECONDS || chainSeconds < idleSeconds || chainSeconds > MAX_CHAIN_SECONDS) throw Error('Home session refresh bounds out of range');
    out[client.clientId] = {chainSeconds, idleSeconds, requireOfflineAccess: true};
  }
  return Object.freeze(out);
}
