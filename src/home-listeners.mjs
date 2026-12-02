// Request handlers of the two NOMADE Home listeners (AUD-01, AUD-31).
// - public: OAuth authorization, its two presentation assets and the MCP resources.
//   The owner console is never routed here; the bare address only redirects to it.
// - admin: the owner console only, on its own private loopback listener (published
//   on the private network). Its guard checks the private origin (same RP ID, private port).
// A global rate limit is taken before any MCP dispatch, so floods are refused before
// token introspection.
import {acceptsHomeConnectorIngress, acceptsHomeConnectorRequest} from './home-connector-identity.mjs';
import {ACCESS_UI_PATHS,loadUiAssets} from './admin-ui.mjs';
import {selectRoute} from './http-routes.mjs';

export const HOME_VAULT_ROUTES = Object.freeze(new Set(['/vault/mcp', '/.well-known/oauth-protected-resource/vault/mcp']));

function refuse(res, status, retryAfter) {
  res.writeHead(status, {'Cache-Control': 'no-store', 'Content-Type': 'application/json', ...(retryAfter ? {'Retry-After': String(retryAfter)} : {})});
  res.end('{"error":"Request refused"}');
}

export function makeHomeHandlers({identity, adminIdentity = null, mcp, proposer = null, admin = null, auth, globalLimit}) {
  if (!identity?.host || typeof mcp !== 'function' || typeof auth !== 'function' || typeof globalLimit?.take !== 'function') throw Error('Home handlers need identity, MCP, authorization and a global limit');
  if (Boolean(admin) !== Boolean(adminIdentity)) throw Error('The owner console needs its private identity');
  const accessAssets = loadUiAssets(undefined, ACCESS_UI_PATHS);
  const publicHandler = (req, res) => {
    if (!acceptsHomeConnectorIngress(req, identity)) return refuse(res, 403);
    const asset = accessAssets.get(req.url);
    if (asset && (req.method === 'GET' || req.method === 'HEAD')) {
      const headers = {'Cache-Control': 'no-cache', 'Content-Type': asset.type, 'X-Content-Type-Options': 'nosniff', ETag: asset.etag};
      if (req.headers['if-none-match'] === asset.etag) {
        res.writeHead(304, headers);
        return res.end();
      }
      res.writeHead(200, {...headers, 'Content-Length': asset.body.length});
      return res.end(req.method === 'HEAD' ? undefined : asset.body);
    }
    if (HOME_VAULT_ROUTES.has(req.url) || proposer?.handles(req.url)) {
      const wait = globalLimit.take('mcp');
      if (wait > 0) return refuse(res, 429, wait);
      return HOME_VAULT_ROUTES.has(req.url) ? mcp(req, res) : proposer.handle(req, res);
    }
    // The bare public address opens the owner console. The target is fixed by the
    // configured identity, never built from the request, so it cannot be turned into a redirect to elsewhere.
    if (adminIdentity && (req.method === 'GET' || req.method === 'HEAD') && req.url.split('?', 1)[0] === '/') {
      res.writeHead(302, {'Cache-Control': 'no-store', Location: adminIdentity.origin + '/admin'});
      return res.end();
    }
    if (req.url.split('?', 1)[0] === '/token/introspection') return refuse(res, 404);
    if (selectRoute(req.url, {homePasskeyEnrollment: true}) === 'authorization') return auth(req, res);
    return refuse(res, 404);
  };
  const adminHandler = admin ? (req, res) => {
    if (!acceptsHomeConnectorRequest(req, adminIdentity)) return refuse(res, 403);
    if (admin.handles(req.url)) return admin.handle(req, res);
    return refuse(res, 404);
  } : null;
  return Object.freeze({publicHandler, adminHandler});
}
