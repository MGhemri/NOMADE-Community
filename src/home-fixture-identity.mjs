export function homeFixtureIdentity(origin) {
  if (typeof origin !== 'string') throw Error('Explicit Home fixture HTTPS origin required');
  const url = new URL(origin);
  const port = Number(url.port);
  const testDomain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+test$/;
  if (url.protocol !== 'https:' || url.origin !== origin || !testDomain.test(url.hostname)
    || url.hostname.length > 253 || port < 1024 || port > 65535) {
    throw Error('Explicit Home fixture HTTPS origin required');
  }
  return Object.freeze({ origin, host: url.host, port, rpID: url.hostname, resource: origin + '/vault/mcp' });
}

export function acceptsHomeFixtureRequest(req, identity) {
  return req.socket.encrypted === true
    && req.socket.localAddress === '127.0.0.1'
    && req.socket.remoteAddress === '127.0.0.1'
    && req.headers.host === identity.host
    && (req.headers.origin === undefined || req.headers.origin === identity.origin)
    && !Object.keys(req.headers).some(name => name === 'forwarded' || name.startsWith('x-forwarded-'));
}
