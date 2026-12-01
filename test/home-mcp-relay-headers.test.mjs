import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer, request} from 'node:http';
import {test} from 'node:test';
import {ApprovedVaultMemory, vaultSpecs} from '../src/approved-vault-memory.mjs';
import {acceptsHomeConnectorIngress, homeConnectorIdentity} from '../src/home-connector-identity.mjs';
import {makeInternalIntrospector} from '../src/internal-introspection.mjs';
import {createOAuthResource} from '../src/oauth-resource.mjs';
import {makeServer} from '../src/server.mjs';

const home = homeConnectorIdentity('https://nomade-relay-fixture.invalid');
const path = '/vault/mcp';
const clientId = 'nomade-home-chatgpt';
const account = 'owner';
const reader = 'fixture-reader';
const resourceClient = 'fixture-resource';
const resourceSecret = 's'.repeat(43);
const token = letter => letter.repeat(43);

function makeAuthorization() {
  const expires = Math.floor(Date.now() / 1000) + 600;
  const access = {kind:'AccessToken', isValid:true, isSenderConstrained:() => false, tokenType:'Bearer',
    clientId, accountId:account, scope:'mcp:read', exp:expires, aud:home.resource, grantId:'fixture-grant'};
  const tokens = new Map([
    [token('a'), access],
    [token('b'), {...access, exp:expires - 1200}],
    [token('c'), {...access, grantId:'revoked-fixture-grant'}],
    [token('d'), {...access, aud:'https://wrong-audience.invalid/vault/mcp'}],
    [token('e'), {...access, scope:'mcp:write'}],
    [token('f'), {...access, clientId:'fixture-other-client', grantId:'other-grant'}],
  ]);
  const provider = {
    issuer:home.origin,
    AccessToken:{find:async value => tokens.get(value)},
    Grant:{find:async id => ({isExpired:false, clientId:id === 'other-grant' ? 'fixture-other-client' : clientId,
      accountId:account})},
    Client:{find:async id => ({clientId:id, subjectType:'public'})},
  };
  const internalIntrospect = makeInternalIntrospector({provider, clientId:resourceClient, clientSecret:resourceSecret,
    resource:home.resource, account, allowedPolicy:async (_ctx, _client, accessToken) =>
      accessToken.grantId !== 'revoked-fixture-grant'});
  return createOAuthResource({issuer:home.origin, introspectionClientId:resourceClient,
    introspectionClientSecret:resourceSecret, clients:new Map([[clientId,{id:reader,scopes:['mcp:read']}]]),
    account, secure:true, vaultResource:true, internalIntrospect, homeConnectorOrigin:home.origin});
}

test('MCP ingress removes the relay field before OAuth and SDK dispatch', async t => {
  const oauth = makeAuthorization();
  const commit = 'a'.repeat(40);
  const note = '02_Projets/Recette.md';
  const memory = new ApprovedVaultMemory({commit, notes:new Map([[note,{path:note}]]), async snapshot() {}}, {
    readerIds:[reader], projectMap:{schema_version:1, approved_commit:commit,
      projects:[{id:'fixture',name:'Recette',status:'active',notes:[note]}]},
  });
  let authorizedRequests = 0;
  const gateway = makeServer({hosts:new Set([home.host]), origin:home.origin, vaultOnly:true, memory,
    toolSpecs:vaultSpecs, resourceMetadata:oauth.metadata, authenticateRequest(req) {
      authorizedRequests++;
      assert.equal(req.headers['x-forwarded-for'], undefined);
      assert.equal(req.headersDistinct['x-forwarded-for'], undefined);
      assert.equal(req.rawHeaders.some((value, index) =>
        index % 2 === 0 && value.toLowerCase() === 'x-forwarded-for'), false);
      return oauth.authenticate(req);
    }});
  const dispatch = gateway.listeners('request')[0];
  const server = createServer((req, res) => {
    // Represent the verified TLS socket in a local HTTP fixture.
    req.socket.encrypted = true;
    req.socket.servername = home.rpID;
    if (!acceptsHomeConnectorIngress(req, home)) return res.writeHead(403).end();
    if (req.url !== path) return res.writeHead(404).end();
    return dispatch(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  const map = {jsonrpc:'2.0', id:1, method:'tools/call',
    params:{name:'vault_bootstrap_memory', arguments:{mode:'project_map'}}};
  const relay = ['X-Forwarded-For', 'opaque fixture metadata'];
  function send({extra = [], bearer = token('a'), host = home.host, method = 'POST',
    url = path, payload = map} = {}) {
    const body = JSON.stringify(payload);
    const headers = ['Host', host, 'Content-Type', 'application/json', 'Accept', 'application/json, text/event-stream', ...extra];
    if (extra.includes('Trailer')) headers.push('Transfer-Encoding', 'chunked');
    else headers.push('Content-Length', String(Buffer.byteLength(body)));
    if (bearer) headers.push('Authorization', 'Bearer ' + bearer);
    return new Promise((resolve, reject) => {
      const req = request({host:'127.0.0.1',port:server.address().port,path:url,method,headers,agent:false,timeout:3000}, res => {
        let output = '';
        res.setEncoding('utf8');
        res.on('data', data => { output += data; });
        res.on('end', () => resolve({status:res.statusCode, output}));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.on('timeout', () => req.destroy(Error('Fixture request timeout')));
      req.end(body);
    });
  }

  await t.test('project map stays identical with and without the field', async () => {
    const direct = await send();
    assert.equal(direct.status, 200);
    const result = JSON.parse(direct.output).result.structuredContent;
    assert.equal(result.mode, 'project_map');
    assert.equal(result.projects.length, 1);
    for (const extra of [relay, ['x-forwarded-for', 'opaque first, opaque second']]) {
      assert.deepEqual(await send({extra}), direct);
    }
  });

  await t.test('duplicate fields, unrecognized relay headers and wrong request identity stop before OAuth', async () => {
    const before = authorizedRequests;
    for (const options of [{extra:[...relay,'x-forwarded-for','second field']},
      {extra:[...relay,'X-Forwarded-Proto','opaque']}, {extra:['Forwarded','opaque']},
      {extra:['Tailscale-User-Login','opaque']}, {extra:['X-Real-Ip','opaque']},
      {extra:[...relay,'Connection','close, X-Forwarded-For']}, {extra:['Trailer','X-Forwarded-For']},
      {extra:[...relay,'Origin','https://wrong-origin.invalid']}, {extra:relay,host:'wrong-host.invalid'},
      {extra:relay,method:'GET'}, {extra:relay,url:path+'?x=1'}, {extra:relay,url:'/admin/status'}]) {
      assert.equal((await send(options)).status, 403);
    }
    assert.equal(authorizedRequests, before);
  });

  await t.test('missing, invalid, expired, revoked, wrong audience, scope and client receive 401', async () => {
    for (const bearer of [null, token('z'), token('b'), token('c'), token('d'), token('e'), token('f')]) {
      assert.equal((await send({extra:relay,bearer})).status, 401);
    }
  });

  await t.test('MCP writes and admin access stay unavailable', async () => {
    const res = await send({extra:relay,payload:{...map,params:{name:'vault_write_note',arguments:{}}}});
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.output).result.isError, true);
    assert.equal((await send({url:'/admin/status'})).status, 404);
  });
});

test('HTTPS, loopback and exact TLS name remain required on the MCP ingress', () => {
  for (const difference of [{encrypted:false}, {servername:'wrong-name.invalid'},
    {remoteAddress:'192.0.2.1'}, {localAddress:'192.0.2.1'}]) {
    const req = {method:'POST', url:path, socket:{encrypted:true,servername:home.rpID,
      remoteAddress:'127.0.0.1',localAddress:'127.0.0.1',...difference},
      headers:{host:home.host,'x-forwarded-for':'opaque'},
      headersDistinct:{host:[home.host],'x-forwarded-for':['opaque']},
      rawHeaders:['Host',home.host,'X-Forwarded-For','opaque']};
    assert.equal(acceptsHomeConnectorIngress(req, home), false);
  }
});
