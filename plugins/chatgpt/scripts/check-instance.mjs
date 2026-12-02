#!/usr/bin/env node
// Validate a NOMADE instance address and print the values to enter in the Claude connector.
// No dependency and no secret: it only reads public discovery information.
import {pathToFileURL} from 'node:url';

// Predefined NOMADE clients (src/home-connector-identity.mjs). ChatGPT has no fixed callback:
// the exact one is shown by ChatGPT and given to the server at installation.
export const CLIENTS = Object.freeze({
  claude: {clientId: 'nomade-home-claude', redirectUri: 'https://claude.ai/api/mcp/auth_callback'},
  chatgpt: {clientId: 'nomade-home-chatgpt', redirectUri: null},
  antigravity: {clientId: 'nomade-home-antigravity', redirectUri: 'https://antigravity.google/oauth-callback'}
});
const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);

export function normalizeInstance(input) {
  let url;
  try { url = new URL(String(input).trim()); } catch { throw Error('INSTANCE_INVALID: enter an address like https://nomade.example.org'); }
  if (url.username || url.password) throw Error('INSTANCE_HAS_CREDENTIALS: remove the user name and password from the address');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL.has(url.hostname))) throw Error('INSTANCE_NOT_HTTPS: the address must start with https://');
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw Error('INSTANCE_INVALID: enter an address like https://nomade.example.org');
  return {origin: url.origin, mcpUrl: `${url.origin}/vault/mcp`};
}

const fail = (code, message) => ({ok: false, code, message});

export async function checkInstance(input, {fetchImpl = fetch, timeoutMs = 8000, client = 'claude'} = {}) {
  if (!Object.hasOwn(CLIENTS, client)) return fail('UNKNOWN_CLIENT', 'Client must be claude, chatgpt or antigravity.');
  let target;
  try { target = normalizeInstance(input); } catch (error) {
    const [code, ...rest] = error.message.split(': ');
    return fail(code, rest.join(': '));
  }
  const get = path => fetchImpl(target.origin + path, {signal: AbortSignal.timeout(timeoutMs), redirect: 'error'});
  try {
    const metadata = await get('/.well-known/oauth-protected-resource/vault/mcp');
    const body = metadata.ok && /json/i.test(metadata.headers.get('content-type') ?? '') ? await metadata.json().catch(() => null) : null;
    if (!body || body.resource !== target.mcpUrl) {
      return fail('NOT_NOMADE', 'This address does not look like a NOMADE instance (no OAuth discovery for /vault/mcp).');
    }
    const mcp = await fetchImpl(target.mcpUrl, {method:'POST', headers:{'content-type':'application/json', accept:'application/json, text/event-stream'}, body:'{}', signal:AbortSignal.timeout(timeoutMs), redirect:'error'});
    if (mcp.status !== 401 || !/^Bearer\b/i.test(mcp.headers.get('www-authenticate') ?? '')) return fail('NOT_NOMADE', 'The MCP endpoint did not issue the expected OAuth challenge.');
    return {ok: true, connector: {name: 'NOMADE', url: target.mcpUrl, clientId: CLIENTS[client].clientId, redirectUri: CLIENTS[client].redirectUri, scope: 'mcp:read'}};
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return fail('TIMEOUT', `No answer within ${timeoutMs / 1000} seconds.`);
    return fail('UNREACHABLE', 'The instance cannot be reached. Check the address and that the server is running.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const flag = args.indexOf('--client');
  const client = flag >= 0 ? args.splice(flag, 2)[1] : 'claude';
  const result = await checkInstance(args[0] ?? '', {client});
  if (!result.ok) {
    console.error(`${result.code}: ${result.message}`);
    process.exitCode = 1;
  } else {
    const {name, url, clientId, redirectUri, scope} = result.connector;
    console.log(`NOMADE instance verified.\nName: ${name}\nURL: ${url}\nOAuth client ID: ${clientId} (no client secret)\nCallback: ${redirectUri ?? 'the exact URL shown by ChatGPT when you add the server'}\nScope: ${scope}`);
  }
}
