#!/usr/bin/env node
// Strict check of NOMADE's PUBLIC address, usable from any machine outside the tailnet
// (no Tailscale client needed, no configuration, no secret):
//   nomade-public-check.mjs <host> [--admin-port 8443] [--system-dns] [--json]
// Exit codes: 0 public and working, 2 not reachable yet (publication or DNS still propagating),
// 1 reachable but answering wrongly. Every endpoint must give its EXPECTED answer; a bare
// "HTTP < 500" is never a success.
import {Resolver} from 'node:dns/promises';
import {isIP} from 'node:net';
import {request} from 'node:https';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';

const PUBLIC_DNS = ['1.1.1.1', '8.8.8.8'];
const NETWORK_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'UND_ERR_SOCKET', 'ECONNABORTED']);

// Tailscale (CGNAT) and private addresses are NOT the public internet: a name that still
// resolves there (MagicDNS) proves nothing about public reachability.
export function isPublicAddress(address) {
  if (isIP(address) !== 4) return false;
  const [a, b] = address.split('.').map(Number);
  return !(a === 10 || a === 127 || a === 0 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224);
}

// Resolve through PUBLIC resolvers, as a device outside the tailnet would, never through MagicDNS.
export async function resolvePublic(host, {servers = PUBLIC_DNS} = {}) {
  const resolver = new Resolver({timeout: 4000, tries: 1});
  resolver.setServers(servers);
  const addresses = await resolver.resolve4(host);
  const found = addresses.find(isPublicAddress);
  if (!found) throw Object.assign(Error('resolves only to private or tailnet addresses'), {code: 'DNS_PRIVATE'});
  return found;
}

function fetchOnce({address, port, hostPort, host, path, method = 'GET', headers = {}, body, ca, timeoutMs}) {
  return new Promise((resolve, reject) => {
    const req = request({host: address, port, servername: host, method, path, ca, rejectUnauthorized: true, agent: false, timeout: timeoutMs,
      headers: {Host: hostPort === 443 ? host : `${host}:${hostPort}`, Connection: 'close', ...headers}}, res => {
      const chunks = [];
      let size = 0;
      res.on('data', chunk => { size += chunk.length; if (size <= 65536) chunks.push(chunk); });
      res.once('end', () => resolve({status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8')}));
      res.once('error', reject);
    });
    req.once('timeout', () => req.destroy(Object.assign(Error('timeout'), {code: 'ETIMEDOUT'})));
    req.once('error', reject);
    req.end(body);
  });
}

const json = text => { try { return JSON.parse(text); } catch { return null; } };
const sameOrigin = (value, origin) => typeof value === 'string' && (value === origin || value.startsWith(origin + '/'));

// Each definition returns null when the answer is exactly the expected one, else a reason.
const CHECKS = (host, adminPort) => {
  const origin = `https://${host}`;
  const consoleUrl = `${origin}:${adminPort}/admin`;
  return [
    {id: 'root-opens-console', port: 443, path: '/', expect: r => r.status === 302 && r.headers.location === consoleUrl ? null
      : `expected 302 to ${consoleUrl}, got ${r.status} ${r.headers.location ?? ''}`.trim()},
    {id: 'mcp-resource-metadata', port: 443, path: '/.well-known/oauth-protected-resource/vault/mcp', expect: r => {
      const body = json(r.text);
      return r.status === 200 && /json/i.test(r.headers['content-type'] ?? '') && body?.resource === `${origin}/vault/mcp` ? null
        : `expected 200 JSON with resource ${origin}/vault/mcp, got ${r.status}`;
    }},
    {id: 'mcp-requires-authorization', port: 443, path: '/vault/mcp', method: 'POST',
      headers: {'content-type': 'application/json', accept: 'application/json, text/event-stream'}, body: '{}', expect: r =>
      r.status === 401 && /^Bearer\b/i.test(r.headers['www-authenticate'] ?? '') ? null
        : `expected 401 with a Bearer challenge for an anonymous call, got ${r.status}`},
    {id: 'oauth-discovery', port: 443, path: '/.well-known/openid-configuration', expect: r => {
      const body = json(r.text);
      const good = r.status === 200 && body?.issuer === origin && sameOrigin(body.authorization_endpoint, origin)
        && sameOrigin(body.token_endpoint, origin) && Array.isArray(body.code_challenge_methods_supported) && body.code_challenge_methods_supported.includes('S256');
      return good ? null : `expected issuer ${origin}, same-origin endpoints and PKCE S256, got ${r.status}`;
    }},
    {id: 'console-not-on-public-port', port: 443, path: '/admin', expect: r => r.status === 404 ? null
      : `the console must not be routed on the MCP address, got ${r.status}`},
    {id: 'console-login', port: adminPort, path: '/admin', expect: r => {
      const ok = (r.status === 200 && /NOMADE/i.test(r.text) && /(?:\/admin\/login|\/admin\/setup)/.test(r.text)) || (r.status === 303 && ['/admin/login','/admin/setup',`${origin}:${adminPort}/admin/login`,`${origin}:${adminPort}/admin/setup`].includes(r.headers.location));
      return ok ? null : `expected the NOMADE console (200 or 303), got ${r.status}`;
    }}
  ];
};

export const classify = error => {
  if (error?.code && NETWORK_CODES.has(error.code)) return 'network';
  if (error?.code === 'DNS_PRIVATE' || /^(ENODATA|ESERVFAIL|ETIMEOUT)$/.test(error?.code ?? '')) return 'network';
  if (/socket hang up|timeout/i.test(error?.message ?? '')) return 'network';
  return 'response'; // TLS identity or protocol error: it answered, but not as NOMADE
};

// One pass. Never throws. state: public | propagating (nothing answers yet) | failed (it answers wrongly).
export async function checkPublicAccess({host, adminPort = 8443, resolve = resolvePublic, connect = (port, address) => ({address, port}), ca, timeoutMs = 8000} = {}) {
  let address;
  try { address = await resolve(host); } catch (error) {
    return {state: 'propagating', via: null, checks: [{id: 'public-dns', ok: false, kind: classify(error), detail: `${host} does not resolve publicly yet (${error.code ?? error.message})`}]};
  }
  const checks = [{id: 'public-dns', ok: true, detail: address}];
  for (const check of CHECKS(host, adminPort)) {
    const target = connect(check.port, address);
    try {
      const response = await fetchOnce({...target, hostPort: check.port, host, path: check.path, method: check.method, headers: check.headers, body: check.body, ca, timeoutMs});
      const reason = check.expect(response);
      checks.push(reason === null ? {id: check.id, ok: true} : {id: check.id, ok: false, kind: 'response', detail: reason});
    } catch (error) {
      checks.push({id: check.id, ok: false, kind: classify(error), detail: error.code ?? error.message});
    }
  }
  const failed = checks.filter(c => !c.ok);
  const state = failed.length === 0 ? 'public' : failed.some(c => c.kind === 'response') ? 'failed' : 'propagating';
  return {state, via: address, checks};
}

const label = {public: 'PUBLIC: every endpoint answers as expected', propagating: 'NOT REACHABLE YET: publication requested, propagation in progress', failed: 'FAILED: reachable but answering wrongly'};
export const describe = result => [label[result.state], ...result.checks.map(c => `  ${c.ok ? 'ok  ' : 'FAIL'} ${c.id}${c.detail ? ` (${c.detail})` : ''}`)].join('\n');

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const {values, positionals} = parseArgs({allowPositionals: true, options: {'admin-port': {type: 'string', default: '8443'}, 'system-dns': {type: 'boolean'}, json: {type: 'boolean'}}});
    const host = positionals[0];
    if (!host || !/^[a-z0-9.-]+$/i.test(host)) throw Error('Usage: nomade-public-check.mjs <host> [--admin-port 8443] [--system-dns] [--json]');
    const adminPort = Number(values['admin-port']);
    const resolve = values['system-dns'] ? async name => (await import('node:dns/promises')).lookup(name, {family: 4}).then(r => r.address) : resolvePublic;
    const result = await checkPublicAccess({host, adminPort, resolve});
    console.log(values.json ? JSON.stringify(result, null, 2) : describe(result));
    process.exitCode = result.state === 'public' ? 0 : result.state === 'propagating' ? 2 : 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
