import {isIP} from 'node:net';

const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const cloudCallback = /^https:\/\/chatgpt\.com\/(?:connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]{1,128})$/;
export const claudeClientId = 'nomade-home-claude';
const claudeCallback = 'https://claude.ai/api/mcp/auth_callback';
export const antigravityClientId = 'nomade-home-antigravity';
const antigravityCallback = 'https://antigravity.google/oauth-callback';

export function homeConnectorIdentity(origin) {
  if (typeof origin !== 'string') throw Error('Explicit canonical HTTPS origin required');
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin || url.port || isIP(url.hostname)
    || !dnsName.test(url.hostname) || url.hostname.length > 253 || url.hostname.endsWith('.test')) {
    throw Error('Explicit canonical HTTPS DNS origin on port 443 required');
  }
  return Object.freeze({origin, host: url.host, rpID: url.hostname, port: 443, resource: `${origin}/vault/mcp`, proposeResource: `${origin}/vault/propose/mcp`});
}

export function parseChatGptHomeClient(client) {
  if (client === undefined) return null;
  if (!client || Object.keys(client).length !== 2 || client.clientId !== 'nomade-home-chatgpt'
    || typeof client.redirectUri !== 'string' || !cloudCallback.test(client.redirectUri)) {
    throw Error('Exact recorded ChatGPT Home callback required');
  }
  return Object.freeze({clientId: client.clientId, redirectUri: client.redirectUri, scopes: ['mcp:read']});
}

export function parseClaudeHomeClient(client) {
  if (client === undefined) return null;
  if (!client || Object.keys(client).length !== 3 || client.clientId !== claudeClientId
    || client.redirectUri !== claudeCallback || typeof client.activation !== 'string'
    || !/^[a-f0-9]{32}$/.test(client.activation)) {
    throw Error('Exact Claude Home client, callback and separate activation required');
  }
  return Object.freeze({clientId: client.clientId, redirectUri: client.redirectUri,
    activation: client.activation, scopes: ['mcp:read']});
}

export function parseAntigravityHomeClient(client) {
  if (client === undefined) return null;
  if (!client || Object.keys(client).length !== 3 || client.clientId !== antigravityClientId
    || client.redirectUri !== antigravityCallback || typeof client.activation !== 'string'
    || !/^[a-f0-9]{32}$/.test(client.activation)) {
    throw Error('Exact Antigravity Home client, callback and separate activation required');
  }
  return Object.freeze({clientId: client.clientId, redirectUri: client.redirectUri,
    activation: client.activation, scopes: ['mcp:read']});
}

export function acceptsHomeConnectorRequest(req, identity) {
  const {socket, headers} = req;
  return socket.encrypted === true && socket.servername === identity.rpID
    && socket.localAddress === '127.0.0.1' && socket.remoteAddress === '127.0.0.1'
    && headers.host === identity.host && (headers.origin === undefined || headers.origin === identity.origin)
    && req.headersDistinct.host?.length === 1 && (req.headersDistinct.origin?.length ?? 0) <= 1
    && !Object.keys(headers).some(name => name === 'forwarded' || name.startsWith('x-forwarded-')
      || name === 'x-real-ip' || name.startsWith('tailscale-'));
}

const forwardedFor = 'x-forwarded-for';

function namesForwardedFor(fields = []) {
  return fields.some(field => field.split(',').some(name => name.trim().toLowerCase() === forwardedFor));
}

export function acceptsHomeConnectorIngress(req, identity) {
  if (req.method !== 'POST' || (req.url !== '/vault/mcp' && req.url !== '/vault/propose/mcp')) return acceptsHomeConnectorRequest(req, identity);

  const {headers, headersDistinct, rawHeaders} = req;
  if (namesForwardedFor(headersDistinct.connection) || namesForwardedFor(headersDistinct.trailer)) return false;
  if (!Object.hasOwn(headersDistinct, forwardedFor)) return acceptsHomeConnectorRequest(req, identity);
  if (headersDistinct[forwardedFor].length !== 1) return false;

  // The SDK adapter can use both Node's parsed headers and the raw header pairs.
  // Discard the observed relay field before dispatch and never inspect its value.
  const sanitized = [];
  let occurrences = 0;
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index].toLowerCase() === forwardedFor) {
      occurrences++;
      continue;
    }
    sanitized.push(rawHeaders[index], rawHeaders[index + 1]);
  }
  if (occurrences !== 1 || rawHeaders.length % 2 !== 0) return false;
  delete headers[forwardedFor];
  delete headersDistinct[forwardedFor];
  req.rawHeaders = sanitized;
  return acceptsHomeConnectorRequest(req, identity);
}
