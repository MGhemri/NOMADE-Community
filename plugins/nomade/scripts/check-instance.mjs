#!/usr/bin/env node
// Validate a NOMADE instance address and print the values to enter in the Claude connector.
// No dependency and no secret: it only reads public discovery information.
import {pathToFileURL} from 'node:url';

const CLIENT_ID = 'nomade-home-claude';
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

export async function checkInstance(input, {fetchImpl = fetch, timeoutMs = 8000} = {}) {
  let target;
  try { target = normalizeInstance(input); } catch (error) {
    const [code, ...rest] = error.message.split(': ');
    return fail(code, rest.join(': '));
  }
  const get = path => fetchImpl(target.origin + path, {signal: AbortSignal.timeout(timeoutMs), redirect: 'error'});
  try {
    const metadata = await get('/.well-known/oauth-protected-resource/vault/mcp');
    const body = metadata.ok && /json/i.test(metadata.headers.get('content-type') ?? '') ? await metadata.json().catch(() => null) : null;
    if (!body || typeof body.resource !== 'string' || !body.resource.endsWith('/vault/mcp')) {
      return fail('NOT_NOMADE', 'This address does not look like a NOMADE instance (no OAuth discovery for /vault/mcp).');
    }
    return {ok: true, connector: {name: 'NOMADE', url: target.mcpUrl, clientId: CLIENT_ID, scope: 'mcp:read'}};
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return fail('TIMEOUT', `No answer within ${timeoutMs / 1000} seconds.`);
    return fail('UNREACHABLE', 'The instance cannot be reached. Check the address and that the server is running.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await checkInstance(process.argv[2] ?? '');
  if (!result.ok) {
    console.error(`${result.code}: ${result.message}`);
    process.exitCode = 1;
  } else {
    const {name, url, clientId, scope} = result.connector;
    console.log(`NOMADE instance verified.\nName: ${name}\nURL: ${url}\nOAuth client ID: ${clientId} (no client secret)\nScope: ${scope}`);
  }
}
