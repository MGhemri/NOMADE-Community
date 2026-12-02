import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {chmod,mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {createServer,request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {mcpSize} from '../packages/nomade-context/index.mjs';
import {openHomeContextGateway} from '../src/home-context-gateway.mjs';
import {antigravityDocumentaryReader,claudeDocumentaryReader,homeConnectorMemory,documentaryConfig,documentaryReader} from '../src/home-documentary-profile.mjs';
import {parseAntigravityHomeClient,parseClaudeHomeClient} from '../src/home-connector-identity.mjs';
import {makeLocalAuthorization} from '../src/local-authorization.mjs';
import {createOAuthResource} from '../src/oauth-resource.mjs';
import {selectRoute} from '../src/http-routes.mjs';
import {makeServer} from '../src/server.mjs';
import {vaultSpecs} from '../src/approved-vault-memory.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const token = () => randomBytes(32).toString('base64url');
const home = 'https://nomade-documentary-fixture.invalid';
const host = new URL(home).host;
const resource = home + '/vault/mcp';
const cloud = {clientId:'nomade-home-chatgpt',redirectUri:'https://chatgpt.com/connector_platform_oauth_redirect'};
const claude = {clientId:'nomade-home-claude',redirectUri:'https://claude.ai/api/mcp/auth_callback',activation:'e'.repeat(32)};
const antigravity = {clientId:'nomade-home-antigravity',redirectUri:'https://antigravity.google/oauth-callback',activation:'b'.repeat(32)};
const demoLocal = {clientId:'fixture-local',redirectUri:'http://127.0.0.1:18446/callback'};
const infra = 'Private/Infrastructure.md';
const journal = 'Private/Journal.md';
const unclassified = 'Private/Unclassified.md';
const confidential = 'Fictive-Only-Secret-8434';

// Only a sequential provider fixture. Production SQL, advisory lock behavior
// and database restart are covered by the distinct MariaDB storage recipe.
function fixturePool(db) {
  db.exec(`CREATE TABLE aimh_oidc_store(kind TEXT,id_hash TEXT,ciphertext BLOB,grant_hash TEXT,
    uid_hash TEXT,user_code_hash TEXT,expires_at INTEGER,consumed_at INTEGER,PRIMARY KEY(kind,id_hash));
    CREATE TABLE aimh_oidc_revoked_grants(grant_hash TEXT PRIMARY KEY,revoked_at INTEGER);
    CREATE TABLE aimh_owner_attempts(scope TEXT PRIMARY KEY,window_id INTEGER,attempts INTEGER);`);
  const query = async (sql,params=[]) => {
    if (sql.startsWith('SELECT GET_LOCK(')) return [{acquired:1}];
    if (sql.startsWith('SELECT RELEASE_LOCK(')) return [{released:1}];
    sql=sql.replace(' FOR UPDATE','');
    const [statement,dupe] = sql.split(' ON DUPLICATE KEY UPDATE ');
    if (dupe) sql=statement+(/\bVALUES\(/.test(dupe)?' ON CONFLICT DO UPDATE SET '+dupe.replace(/VALUES\((\w+)\)/g,'excluded.$1'):' ON CONFLICT DO NOTHING');
    const handle=db.prepare(sql);
    return sql.startsWith('SELECT') ? handle.all(...params) : {affectedRows:handle.run(...params).changes};
  };
  const connection={query,beginTransaction:async()=>db.exec('BEGIN'),commit:async()=>db.exec('COMMIT'),
    rollback:async()=>db.exec('ROLLBACK'),release:async()=>{},destroy:()=>{}};
  return {query,getConnection:async()=>connection};
}

async function fixtureProfile({includeUnclassified = false} = {}) {
  const root=await mkdtemp(join(tmpdir(),'nomade-home-doc-test-'));
  await mkdir(join(root,'notes','Private'),{recursive:true});
  const contents=new Map([[journal,'# Long journal\n'+('Échange fictif.\n'.repeat(1500))+`Password: ${confidential}\n`],
    [infra,'# Infrastructure privée de recette\n']]);
  if(includeUnclassified)contents.set(unclassified,'# Note\n\n## Recette\n\nMarqueur hors projet.\n');
  const commit='a'.repeat(40);
  const notes=[];
  for(const [path,text] of contents){
    await writeFile(join(root,'notes',path),text);
    notes.push({path,sha256:sha(text),bytes:Buffer.byteLength(text)});
  }
  const fields={
    manifestSha256:['manifest.json',{commit,notes}],
    projectMapSha256:['project-map.json',{schema_version:1,approved_commit:commit,projects:[{id:'fixture',name:'Recette',notes:[journal,infra]}]}],
    policySha256:['mcp-policy.json',{approved_commit:commit,root_tree:'d'.repeat(40),withheld_paths:[infra]}]
  };
  const config={root,commit,activation:'b'.repeat(32)};
  for(const [key,[name,data]] of Object.entries(fields)){
    const contents=JSON.stringify(data);
    config[key]=sha(contents);
    await writeFile(join(root,name),contents);
  }
  return config;
}

function client(server,cookies=new Map()) {
  return (path,{body,type,bearer,crossOrigin}={})=>new Promise((resolve,reject)=>{
    const headers={Host:host,Cookie:[...cookies].map(pair=>pair.join('=')).join('; ')};
    if(body) Object.assign(headers,{'Content-Length':Buffer.byteLength(body),'Content-Type':type ?? 'application/x-www-form-urlencoded'});
    if(crossOrigin || path.startsWith('/interaction/')) headers.Origin=crossOrigin ?? home;
    if(bearer) headers.Authorization=`Bearer ${bearer}`;
    if(type==='application/json') headers.Accept='application/json, text/event-stream';
    const req=request({host:'127.0.0.1',port:server.address().port,path,method:body?'POST':'GET',headers,agent:false,timeout:5000},res=>{
      for(const raw of res.headers['set-cookie']??[]){const [part]=raw.split(';'); const i=part.indexOf('=');cookies.set(part.slice(0,i),part.slice(i+1));}
      let text='';
      res.setEncoding('utf8');res.on('data',chunk=>text+=chunk);res.on('error',reject);
      res.on('end',()=>resolve({status:res.statusCode,location:res.headers.location,text}));
    });
    req.on('error',reject);req.on('timeout',()=>req.destroy(Error('Fixture request timeout')));req.end(body);
  });
}

const form = values => ({body:new URLSearchParams(values).toString()});
const next = result => {
  assert.equal(result.status,303);
  const url=new URL(result.location,home);
  assert.equal(url.origin,home);
  return url.pathname+url.search;
};
function begin(c, verifier, scope='openid mcp:read') {
  return '/auth?'+new URLSearchParams({client_id:c.clientId,redirect_uri:c.redirectUri,response_type:'code',
    state:token(),...(scope===null?{}:{scope}),resource,code_challenge_method:'S256',
    code_challenge:createHash('sha256').update(verifier).digest('base64url')});
}
async function authorize(send,owner,{expectedDocumentary=false,allow=true,oauthClient=cloud,scope}={}) {
  const verifier=token();
  let consent=next(await send(begin(oauthClient,verifier,scope)));
  const csrf = html => /name="csrf" value="([a-f0-9]{64})"/.exec(html)?.[1];
  let page=await send(consent);
  if (page.text.includes('<h1>Connexion propriétaire</h1>')) {
    assert.ok(csrf(page.text));
    const signedIn=await send(consent,form({decision:'allow',csrf:csrf(page.text),credential:owner,otp:'123456'}));
    consent=next(await send(next(signedIn)));
    page=await send(consent);
  }
  assert.ok(csrf(page.text));
  assert.equal(page.text.includes('Mémoire documentaire réelle.'),expectedDocumentary);
  if (oauthClient === claude) assert.match(page.text,/Autoriser Claude à lire les notes approuvées/);
  if (oauthClient === antigravity) assert.match(page.text,/Autoriser Antigravity à lire les notes approuvées/);
  assert.match(page.text,/<li>mcp:read<\/li>/);
  const selected=await send(consent,form({decision:allow?'allow':'deny',csrf:csrf(page.text)}));
  const finished=await send(next(selected));
  assert.equal(finished.status,303);
  const redirect=new URL(finished.location);
  assert.equal(redirect.origin+redirect.pathname,oauthClient.redirectUri);
  if(!allow){assert.equal(redirect.searchParams.get('error'),'access_denied');return;}
  const result=await send('/token',form({grant_type:'authorization_code',client_id:oauthClient.clientId,redirect_uri:oauthClient.redirectUri,
    code:redirect.searchParams.get('code'),code_verifier:verifier,...([claude, antigravity].includes(oauthClient) ? {resource} : {})}));
  assert.equal(result.status,200,JSON.parse(result.text).error);
  const value=JSON.parse(result.text);
  assert.ok(value.access_token);
  assert.equal(value.expires_in,900);
  assert.equal(value.refresh_token,undefined);
  if([claude, antigravity].includes(oauthClient)) assert.equal(value.scope,'mcp:read');
  return value.access_token;
}

function documentaryFixture(t) {
  const db=new DatabaseSync(':memory:');
  const pool=fixturePool(db);
  const owner=token();
  const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  const servers=[];
  t.after(async()=>{for(const s of servers)await new Promise(resolve=>s.close(resolve));db.close();});
  const options={pool,port:443,...demoLocal,scopes:['mcp:read'],secure:true,acceptRequest:()=>true,homeConnectorOrigin:home,homeChatGptClient:cloud,
    secondFactor:async otp=>otp==='123456',ownerCredentialHash:sha(owner),encryptionKey:randomBytes(32),cookieKey:token(),csrfKey:randomBytes(32),
    jwks:{keys:[{...privateKey.export({format:'jwk'}),use:'sig',alg:'RS256',kid:'fixture'}]},
    introspectionClientId:'fixture-introspection',introspectionClientSecret:token()};
  async function start(projection, {readProfile, indexDirectory, introspect, claudeClient, antigravityClient} = {}){
    const auth=makeLocalAuthorization({...options,homeDocumentConsent:projection?.consent,
      homeClaudeClient:claudeClient,homeClaudeConsent:projection?.claudeConsent,
      homeAntigravityClient:antigravityClient,homeAntigravityConsent:projection?.antigravityConsent});
    const clients=new Map([[cloud.clientId,{id:documentaryReader,scopes:['mcp:read']}] ]);
    if(claudeClient)clients.set(claudeClient.clientId,{id:claudeDocumentaryReader,scopes:['mcp:read']});
    if(antigravityClient)clients.set(antigravityClient.clientId,{id:antigravityDocumentaryReader,scopes:['mcp:read']});
    const oauth=createOAuthResource({...options,issuer:auth.issuer,
      internalIntrospect:introspect ? input => introspect(auth.introspect, input) : auth.introspect,account:'owner',vaultResource:true,
      clients});
    const tools=indexDirectory
      ? await openHomeContextGateway({profile:projection, readProfile, indexDirectory,
        authenticateRequest:oauth.authenticate, serviceOwnership:false})
      : {memory:await homeConnectorMemory(projection,[documentaryReader],{serviceOwnership:false}),toolSpecs:vaultSpecs,
        authenticateRequest:oauth.authenticate};
    const hosts = new Set([host]);
    const gateway=makeServer({...tools,hosts,origin:home,vaultOnly:true,resourceMetadata:oauth.metadata});
    const server=createServer((req,res)=>{
      // Cookie transport shim only in the fixture; real TLS/host guards stay in app-home-connector.
      req.socket.encrypted=true;
      if(req.url==='/vault/mcp'||req.url==='/.well-known/oauth-protected-resource/vault/mcp')return gateway.listeners('request')[0](req,res);
      if(req.url!=='/token/introspection'&&selectRoute(req.url)==='authorization')return auth.server.listeners('request')[0](req,res);
      res.writeHead(404).end();
    });
    servers.push(server);server.listen(0,'127.0.0.1'); await once(server,'listening');
    hosts.add('127.0.0.1:'+server.address().port);
    return server;
  }
  return {owner, start};
}

test('Claude uses a separate read grant with the existing Home Context index',async t=>{
  const config=await fixtureProfile({includeUnclassified:true});
  const indexDirectory=await mkdtemp(join(tmpdir(),'nomade-claude-context-test-'));
  t.after(async()=>{
    await rm(config.root,{recursive:true,force:true});
    await rm(indexDirectory,{recursive:true,force:true});
  });
  const {owner,start}=documentaryFixture(t);
  const original=documentaryConfig({documentary:config},cloud);
  const parsedClient=parseClaudeHomeClient(claude);
  const profile=documentaryConfig({documentary:config},cloud,parsedClient);
  assert.equal(profile.consent,original.consent);
  assert.notEqual(profile.claudeConsent,original.consent);
  assert.throws(()=>documentaryConfig({},cloud,parsedClient),/pinned documentary profile/);
  assert.throws(()=>parseClaudeHomeClient({...claude,redirectUri:cloud.redirectUri}),/Exact Claude Home/);
  assert.throws(()=>parseClaudeHomeClient({...claude,activation:undefined}),/Exact Claude Home/);

  const settings=(active,claudeClient)=>({indexDirectory,readProfile:async()=>active,claudeClient});
  const previous=await start(original,settings(original));
  const chatGptToken=await authorize(client(previous),owner,{expectedDocumentary:true});
  const indexFiles=await readdir(indexDirectory);
  assert.equal(indexFiles.length,1);
  const server=await start(profile,settings(profile,claude));
  const send=client(server);
  const raw=(target,bearer,name,args={})=>client(target)('/vault/mcp',{type:'application/json',bearer,
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
  const mapName='vault_bootstrap_memory';
  const mapArgs={mode:'project_map'};
  const chatGptMap=await raw(previous,chatGptToken,mapName,mapArgs);
  assert.equal(chatGptMap.status,200);
  assert.deepEqual(await raw(server,chatGptToken,mapName,mapArgs),chatGptMap);
  assert.equal((await send(begin({...claude,redirectUri:cloud.redirectUri},token()))).status,400);
  assert.equal((await send(next(await send(begin(claude,token(),'mcp:read mcp:write'))))).status,403);
  assert.equal((await raw(server,null,mapName,mapArgs)).status,401);
  const metadata=JSON.parse((await send('/.well-known/oauth-protected-resource/vault/mcp')).text);
  assert.equal(metadata.resource,resource);
  assert.deepEqual(metadata.authorization_servers,[home]);
  assert.deepEqual(metadata.scopes_supported,['mcp:read']);
  const issuer=JSON.parse((await send('/.well-known/oauth-authorization-server')).text);
  assert.deepEqual(issuer.code_challenge_methods_supported,['S256']);
  assert.ok(issuer.token_endpoint_auth_methods_supported.includes('none'));
  assert.equal(issuer.registration_endpoint,undefined);

  const cookies=new Map();
  const sharedBrowser=client(server,cookies);
  const secondChatGptToken=await authorize(sharedBrowser,owner,{expectedDocumentary:true});
  const policy={expectedDocumentary:true,oauthClient:claude,scope:'mcp:read'};
  await authorize(sharedBrowser,owner,{...policy,allow:false});
  assert.equal((await raw(server,secondChatGptToken,mapName,mapArgs)).status,200);
  const claudeToken=await authorize(sharedBrowser,owner,policy);
  const sdk=new Client({name:'claude-home-oauth-fixture',version:'1'});
  const transport=new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/vault/mcp`),{
    requestInit:{headers:{Authorization:'Bearer '+claudeToken}}
  });
  await sdk.connect(transport);
  t.after(()=>sdk.close());
  const tools=(await sdk.listTools()).tools.map(tool=>tool.name);
  assert.ok(tools.includes(mapName)&&tools.includes('project_resume'));
  assert.ok(!tools.some(name=>/append|write|propos|handoff|sync/i.test(name)));
  const call=(name,args)=>sdk.callTool({name,arguments:args});
  const map=await call(mapName,mapArgs);
  assert.deepEqual(map,JSON.parse(chatGptMap.text).result);
  const data=JSON.parse(map.content[0].text);
  assert.deepEqual(data.projects[0].notes,[journal]);
  const budget=1500;
  const resumed=await call('project_resume',{project_id:'fixture',question:'On reprend la recette',budget,spent:data.tokens.response});
  assert.equal(resumed.isError,undefined,resumed.content[0].text);
  const context=JSON.parse(resumed.content[0].text);
  assert.equal(context.tokens.spent_before,data.tokens.response);
  assert.equal(context.tokens.cumulative,data.tokens.response+context.tokens.response);
  assert.ok(context.tokens.cumulative<=budget);
  assert.ok(!resumed.content[0].text.includes(unclassified));
  assert.equal((await call('vault_read_note',{path:infra})).isError,true);
  assert.equal((await call('vault_append_note',{})).isError,true);
  const plain=await raw(await start(original),chatGptToken,mapName,mapArgs);
  assert.equal(plain.status,200);
  assert.ok(Buffer.byteLength(chatGptMap.text)<Buffer.byteLength(plain.text));
  t.diagnostic(`N0 compact ${data.tokens.response} estimated tokens. Scoped resume ${context.tokens.response}. Total ${context.tokens.cumulative}/${budget}. N0 JSON-RPC ${Buffer.byteLength(chatGptMap.text)} vs ${Buffer.byteLength(plain.text)} bytes.`);

  const disabled=await start(original,settings(original));
  assert.equal((await raw(disabled,claudeToken,mapName,mapArgs)).status,401);
  assert.equal((await client(disabled)(begin(claude,token()))).status,400);
  assert.deepEqual(await raw(disabled,chatGptToken,mapName,mapArgs),chatGptMap);
  const newClient={...claude,activation:'f'.repeat(32)};
  const rotated=documentaryConfig({documentary:config},cloud,parseClaudeHomeClient(newClient));
  const restarted=await start(rotated,settings(rotated,newClient));
  assert.equal((await raw(restarted,claudeToken,mapName,mapArgs)).status,401);
  assert.deepEqual(await raw(restarted,chatGptToken,mapName,mapArgs),chatGptMap);
  const newToken=await authorize(client(restarted,cookies),owner,policy);
  assert.deepEqual(await raw(restarted,newToken,mapName,mapArgs),chatGptMap);
  assert.deepEqual(await readdir(indexDirectory),indexFiles);
});

test('Antigravity uses a separate read grant with the existing Home Context index',async t=>{
  const config=await fixtureProfile({includeUnclassified:true});
  const indexDirectory=await mkdtemp(join(tmpdir(),'nomade-antigravity-context-test-'));
  t.after(async()=>{
    await rm(config.root,{recursive:true,force:true});
    await rm(indexDirectory,{recursive:true,force:true});
  });
  const {owner,start}=documentaryFixture(t);
  const original=documentaryConfig({documentary:config},cloud);
  const parsedClaude=parseClaudeHomeClient(claude);
  const parsedAntigravity=parseAntigravityHomeClient(antigravity);
  const profile=documentaryConfig({documentary:config},cloud,parsedClaude,parsedAntigravity);
  assert.equal(profile.consent,original.consent);
  assert.notEqual(profile.antigravityConsent,original.consent);
  assert.notEqual(profile.antigravityConsent,profile.claudeConsent);
  assert.throws(()=>documentaryConfig({},cloud,parsedClaude,parsedAntigravity),/pinned documentary profile/);
  assert.throws(()=>parseAntigravityHomeClient({...antigravity,redirectUri:cloud.redirectUri}),/Exact Antigravity Home/);
  assert.throws(()=>parseAntigravityHomeClient({...antigravity,activation:undefined}),/Exact Antigravity Home/);

  const withoutAntigravity=documentaryConfig({documentary:config},cloud,parsedClaude);
  const settings=(active,antigravityClient)=>({indexDirectory,readProfile:async()=>active,claudeClient:claude,antigravityClient});
  const previous=await start(withoutAntigravity,settings(withoutAntigravity));
  const chatGptToken=await authorize(client(previous),owner,{expectedDocumentary:true});
  const claudeToken=await authorize(client(previous),owner,{expectedDocumentary:true,oauthClient:claude,scope:'mcp:read'});
  const indexFiles=await readdir(indexDirectory);
  assert.equal(indexFiles.length,1);
  const server=await start(profile,settings(profile,antigravity));
  const send=client(server);
  const raw=(target,bearer,name,args={})=>client(target)('/vault/mcp',{type:'application/json',bearer,
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
  const mapName='vault_bootstrap_memory';
  const mapArgs={mode:'project_map'};
  const chatGptMap=await raw(previous,chatGptToken,mapName,mapArgs);
  assert.equal(chatGptMap.status,200);
  assert.deepEqual(await raw(server,chatGptToken,mapName,mapArgs),chatGptMap);
  const claudeMap=await raw(previous,claudeToken,mapName,mapArgs);
  assert.equal(claudeMap.status,200);
  assert.deepEqual(await raw(server,claudeToken,mapName,mapArgs),claudeMap);
  assert.equal((await send(begin({...antigravity,redirectUri:cloud.redirectUri},token()))).status,400);
  for(const forbidden of ['mcp:read mcp:write', 'mcp:write', 'mcp:handoff', 'mcp:propose', 'admin']){
    assert.equal((await send(next(await send(begin(antigravity,token(),forbidden))))).status,403);
  }
  const policy={expectedDocumentary:true,oauthClient:antigravity,scope:'mcp:read'};
  // Scope absent: defaults only for Antigravity to mcp:read, but still enforces explicit owner consent
  const scopeAbsentBrowser = client(server);
  await authorize(scopeAbsentBrowser, owner, {...policy, scope: null, allow: false});
  const scopeAbsentToken = await authorize(scopeAbsentBrowser, owner, {...policy, scope: null, allow: true});
  assert.equal((await raw(server, scopeAbsentToken, mapName, mapArgs)).status, 200);

  // Cloud client does not receive scope defaulting: omitting scope is rejected
  assert.equal((await send(next(await send(begin(cloud,token(),null))))).status,403);

  assert.equal((await raw(server,null,mapName,mapArgs)).status,401);
  const metadata=JSON.parse((await send('/.well-known/oauth-protected-resource/vault/mcp')).text);
  assert.equal(metadata.resource,resource);
  assert.deepEqual(metadata.authorization_servers,[home]);
  assert.deepEqual(metadata.scopes_supported,['mcp:read']);

  const cookies=new Map();
  const sharedBrowser=client(server,cookies);
  await authorize(sharedBrowser,owner,{...policy,allow:false});
  assert.equal((await raw(server,chatGptToken,mapName,mapArgs)).status,200);
  assert.equal((await raw(server,claudeToken,mapName,mapArgs)).status,200);
  const antigravityToken=await authorize(sharedBrowser,owner,policy);
  const sdk=new Client({name:'antigravity-home-oauth-fixture',version:'1'});
  const transport=new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/vault/mcp`),{
    requestInit:{headers:{Authorization:'Bearer '+antigravityToken}}
  });
  await sdk.connect(transport);
  t.after(()=>sdk.close());
  const tools=(await sdk.listTools()).tools.map(tool=>tool.name);
  assert.ok(tools.includes(mapName)&&tools.includes('project_resume'));
  assert.ok(!tools.some(name=>/append|write|propos|handoff|sync/i.test(name)));
  const call=(name,args)=>sdk.callTool({name,arguments:args});
  const map=await call(mapName,mapArgs);
  assert.deepEqual(map,JSON.parse(chatGptMap.text).result);
  const data=JSON.parse(map.content[0].text);
  assert.deepEqual(data.projects[0].notes,[journal]);
  const budget=1500;
  const resumed=await call('project_resume',{project_id:'fixture',question:'On reprend la recette Antigravity',budget,spent:data.tokens.response});
  assert.equal(resumed.isError,undefined,resumed.content[0].text);
  const context=JSON.parse(resumed.content[0].text);
  assert.equal(context.tokens.spent_before,data.tokens.response);
  assert.equal(context.tokens.cumulative,data.tokens.response+context.tokens.response);
  assert.ok(context.tokens.cumulative<=budget);
  assert.ok(!resumed.content[0].text.includes(unclassified));
  assert.equal((await call('vault_read_note',{path:infra})).isError,true);
  assert.equal((await call('vault_append_note',{})).isError,true);
  t.diagnostic(`N0 compact ${data.tokens.response} estimated tokens. Scoped resume ${context.tokens.response}. Total ${context.tokens.cumulative}/${budget}.`);

  const disabled=await start(withoutAntigravity,settings(withoutAntigravity,undefined));
  assert.equal((await raw(disabled,antigravityToken,mapName,mapArgs)).status,401);
  assert.equal((await client(disabled)(begin(antigravity,token()))).status,400);
  assert.deepEqual(await raw(disabled,chatGptToken,mapName,mapArgs),chatGptMap);
  assert.deepEqual(await raw(disabled,claudeToken,mapName,mapArgs),claudeMap);
  const newClient={...antigravity,activation:'c'.repeat(32)};
  const rotated=documentaryConfig({documentary:config},cloud,parsedClaude,parseAntigravityHomeClient(newClient));
  const restarted=await start(rotated,settings(rotated,newClient));
  assert.equal((await raw(restarted,antigravityToken,mapName,mapArgs)).status,401);
  assert.deepEqual(await raw(restarted,chatGptToken,mapName,mapArgs),chatGptMap);
  assert.deepEqual(await raw(restarted,claudeToken,mapName,mapArgs),claudeMap);
  const newToken=await authorize(client(restarted,cookies),owner,policy);
  assert.deepEqual(await raw(restarted,newToken,mapName,mapArgs),chatGptMap);
  assert.deepEqual(await readdir(indexDirectory),indexFiles);
});

test('documentary cutover requires fresh consent and rollback restores synthetic content',async t=>{
  const config=await fixtureProfile();
  t.after(() => rm(config.root,{recursive:true,force:true}));
  const profile=documentaryConfig({documentary:config},cloud);
  assert.throws(()=>documentaryConfig({documentary:config,sessionRefresh:true},cloud));
  await assert.rejects(homeConnectorMemory({...profile,policySha256:'0'.repeat(64)},[],{serviceOwnership:false}),/fingerprint/);
  await assert.rejects(homeConnectorMemory(profile,[]),/service account|ownership/);
  const {owner,start}=documentaryFixture(t);
  const mcp=(send,bearer,name,args)=>send('/vault/mcp',{type:'application/json',bearer,
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
  const result=reply=>JSON.parse(reply.text).result;
  const demo=client(await start(null));
  const demoToken=await authorize(demo,owner);
  assert.equal(result(await mcp(demo,demoToken,'vault_bootstrap_memory',{mode:'project_map'})).structuredContent.commit_sha,'2'.repeat(40));
  const documentary=await start(profile);
  const unauthenticated=client(documentary);
  assert.equal((await mcp(unauthenticated,demoToken,'vault_bootstrap_memory',{})).status,401);
  assert.equal((await mcp(unauthenticated,null,'vault_bootstrap_memory',{})).status,401);
  assert.equal((await unauthenticated('/token/introspection')).status,404);
  assert.equal((await unauthenticated('/admin/status')).status,404);
  assert.equal((await unauthenticated(begin(demoLocal,token()))).status,400);
  await authorize(client(documentary),owner,{expectedDocumentary:true,allow:false});
  const docClient=client(documentary);
  const allowed=await authorize(docClient,owner,{expectedDocumentary:true});
  const map=result(await mcp(docClient,allowed,'vault_bootstrap_memory',{})).structuredContent;
  assert.equal(map.commit_sha,config.commit);
  assert.deepEqual(map.projects[0].notes,[journal]);
  for(const [tool,args] of [['vault_bootstrap_memory',{mode:'full'}],['vault_read_note',{path:infra}],['vault_append_note',{}]]){
    assert.equal(result(await mcp(docClient,allowed,tool,args)).isError,true);
  }
  const first=result(await mcp(docClient,allowed,'vault_read_note',{path:journal})).structuredContent.note;
  assert.ok(first.next_offset>0);
  const tail=result(await mcp(docClient,allowed,'vault_read_note',{path:journal,offset:first.next_offset})).structuredContent.note;
  assert.ok(tail.content.includes('[REDACTED_SECRET]')&&!tail.content.includes(confidential));
  const rotated=await start(documentaryConfig({documentary:{...config,activation:'c'.repeat(32)}},cloud));
  assert.equal((await mcp(client(rotated),allowed,'vault_bootstrap_memory',{})).status,401);
  const rolledBack=client(await start(null));
  assert.equal(result(await mcp(rolledBack,allowed,'vault_bootstrap_memory',{mode:'project_map'})).structuredContent.commit_sha,'2'.repeat(40));
  assert.equal(result(await mcp(rolledBack,allowed,'vault_read_note',{path:journal})).isError,true);
});

test('Context on Home keeps N0 and scopes, checks active pins, and budgets expansion', async t => {
  const config = await fixtureProfile({includeUnclassified:true});
  const indexDirectory = await mkdtemp(join(tmpdir(), 'nomade-home-ctx-index-'));
  t.after(async () => {
    await rm(indexDirectory,{recursive:true,force:true});
    await rm(config.root,{recursive:true,force:true});
  });
  const profile = documentaryConfig({documentary:config},cloud);
  const {owner,start} = documentaryFixture(t);
  let active = profile;
  let remainingIntrospections = Infinity;
  const settings = {indexDirectory,readProfile:async () => active,
    introspect:async (next, request) => --remainingIntrospections < 0 ? {active:false} : next(request)};
  const baseline = await start(profile);
  const server = await start(profile,settings);
  const bearer = await authorize(client(server),owner,{expectedDocumentary:true});
  const n0 = {name:'vault_bootstrap_memory',arguments:{mode:'project_map'}};
  const callRaw = (surface, params, access=bearer) => client(surface)('/vault/mcp',{type:'application/json',bearer:access,
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params})});
  const plainMap = await callRaw(baseline,n0);
  const integratedMap = await callRaw(server,n0);
  assert.equal(plainMap.status,200);
  assert.equal(integratedMap.status,200);
  assert.equal((await callRaw(server,n0,null)).status,401);
  const legacyMap = JSON.parse(plainMap.text).result;
  const compactMap = JSON.parse(integratedMap.text).result;
  assert.equal(compactMap.structuredContent,undefined);
  assert.equal(compactMap.content.length,1);
  assert.equal(compactMap.content[0].type,'text');
  assert.ok(Buffer.byteLength(integratedMap.text)<Buffer.byteLength(plainMap.text));
  const {tokens,...map} = JSON.parse(compactMap.content[0].text);
  assert.deepEqual(map,legacyMap.structuredContent);
  assert.equal(tokens.response,mcpSize({...map,tokens},'text-only'));
  assert.ok(tokens.response>mcpSize(map,'text-only'));
  assert.deepEqual(map.projects[0].notes,[journal]);

  const sdk = new Client({name:'home-context-fixture',version:'1'});
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/vault/mcp`),{
    requestInit:{headers:{Authorization:'Bearer '+bearer}}
  });
  await sdk.connect(transport);
  t.after(() => sdk.close());
  const catalog = await sdk.listTools();
  assert.equal(catalog.tools.filter(tool => tool.name.startsWith('project_')).length,5);
  assert.match(catalog.tools.find(tool => tool.name === n0.name).description,/tokens\.response.*spent/);
  assert.match(catalog.tools.find(tool => tool.name === 'project_resume').description,/tokens\.cumulative/);
  const call = (name, values) => sdk.callTool({name,arguments:values});
  const parsed = result => JSON.parse(result.content[0].text);
  const search = (args) => call('project_search_sections',args);
  assert.deepEqual(await call('vault_bootstrap_memory',{mode:'project_map'}),compactMap);
  assert.deepEqual(await call('vault_bootstrap_memory',{}),compactMap);
  const contextArgs = {project_id:'fixture',question:'On reprend',budget:3000,spent:tokens.response};
  const resume = await call('project_resume',contextArgs);
  assert.equal(resume.isError,undefined,resume.content[0].text);
  assert.equal(resume.structuredContent,undefined);
  const resumed = parsed(resume);
  assert.equal(resumed.tokens.spent_before,tokens.response);
  assert.equal(resumed.tokens.response,mcpSize(resumed,'text-only'));
  assert.equal(resumed.tokens.cumulative,tokens.response+resumed.tokens.response);
  assert.ok(resumed.tokens.cumulative<=contextArgs.budget);
  const expansions = resumed.coverage.expand_by_category;
  assert.ok(expansions.filter(x => x.tool==='project_search_sections' && !x.unavailable).length>=2);
  for(const x of expansions.filter(x => x.tool==='project_search_sections' && !x.unavailable)){
    assert.equal(x.spent_from,'tokens.cumulative');
    const spent = resumed.tokens.cumulative;
    const allowance = x.args.budget-spent;
    assert.ok(allowance>=300 && allowance<=Math.min(800,contextArgs.budget-spent));
    const followUp = await call(x.tool,{...x.args,spent});
    assert.equal(followUp.isError,undefined,followUp.content[0].text);
    assert.ok(mcpSize(parsed(followUp),'text-only')+spent<=x.args.budget);
  }
  const scoped = await search({project_id:'fixture',query:'Marqueur hors projet'});
  const global = await search({query:'Marqueur hors projet'});
  assert.ok(global.content[0].text.includes(unclassified));
  assert.ok(mcpSize(parsed(global),'text-only') <= 1500);
  assert.ok(!scoped.content[0].text.includes(unclassified));
  assert.ok(!(await search({query:'Infrastructure privée'})).content[0].text.includes(infra));
  assert.equal(parsed(await search({query:'Marqueur',budget:3001})).status,400);
  assert.equal(parsed(await search({query:'Marqueur',spent:1500})).status,400);
  assert.equal(parsed(await search({query:'Marqueur',budget:1500,spent:1499})).status,413);

  // A grant can disappear after the incoming request has been accepted.
  remainingIntrospections = 1;
  assert.equal(parsed(await call('project_resume',contextArgs)).status,403);
  remainingIntrospections = Infinity;
  active = documentaryConfig({documentary:{...config,activation:'c'.repeat(32)}},cloud);
  assert.equal(parsed(await call('project_resume',contextArgs)).status,403);
  active = profile;

  const policyFile = join(config.root,'mcp-policy.json');
  const policy = await readFile(policyFile,'utf8');
  await writeFile(policyFile,policy+'\n');
  assert.equal(parsed(await call('project_resume',contextArgs)).status,409);
  await writeFile(policyFile,policy);

  const indexFiles = await readdir(indexDirectory);
  assert.equal(indexFiles.length,1);
  const index = join(indexDirectory,indexFiles[0]);
  if(process.getuid){
    await chmod(indexDirectory,0o750);
    assert.equal(parsed(await call('project_resume',contextArgs)).status,503);
    await chmod(indexDirectory,0o700);
    await chmod(index,0o640);
    assert.equal(parsed(await call('project_resume',contextArgs)).status,503);
    await chmod(index,0o600);
  }
  assert.equal((await call('project_resume',contextArgs)).isError,undefined);
  const saved = await readFile(index,'utf8');
  await writeFile(index,saved+' corrupt');
  await assert.rejects(start(profile,settings),/index unusable/i);
  await writeFile(index,saved);
  assert.equal((await callRaw(await start(profile,settings),n0)).text,integratedMap.text);
});

// PR-06c-2: the NRP-lite publication record pinned in the generation policy reaches the real
// MCP path. Owner value and kept value render without integrity error, the old path of an
// attested move answers `moved`, and a grant revoked in flight still refuses. Fictional data.
async function nrpFixtureProfile() {
  const {renderReportNote, reportId, validateReport} = await import('../src/doc-report.mjs');
  const {projectSanitizedNote} = await import('../src/home-documentary-source.mjs');
  const root = await mkdtemp(join(tmpdir(), 'nomade-home-nrp-test-'));
  const base = {schema_version: 2, project_id: 'fixture', mission: 'MSN-NRP', revision: 1, source_ref: 'fixture://nrp', summary: 'Rapport.', completed: [], blockers: [], next_actions: [], references: []};
  const ra = {...base, at: '2026-11-12T09:00:00Z', decisions: [{key: 'hebergement', text: 'Raspberry Pi'}, {key: 'auth', text: 'OAuth seul'}]};
  const rb = {...base, revision: 2, mission: 'MSN-NRP-2', at: '2026-11-13T09:00:00Z', decisions: [{key: 'hebergement', text: 'VPS'}, {key: 'auth', text: 'OAuth + clé API'}]};
  const [ia, ib] = [ra, rb].map(r => reportId(validateReport(r)));
  const moved = 'Projets/Nouveau.md';
  const contents = new Map([['01_Inbox/AI_Reports/fixture/r-a.md', renderReportNote(ra, {agent: 'agent-a'})], ['01_Inbox/AI_Reports/fixture/r-b.md', renderReportNote(rb, {agent: 'agent-b'})],
    [moved, '# Nouveau\n\nNote déplacée par le propriétaire.\n']]);
  const commit = 'a'.repeat(40), notes = [];
  for (const [path, text] of contents) {
    await mkdir(join(root, 'notes', path.split('/').slice(0, -1).join('/')), {recursive: true});
    await writeFile(join(root, 'notes', path), text);
    notes.push({path, sha256: sha(text), bytes: Buffer.byteLength(text)});
  }
  const nrp = {schema: 1, owner_records: {schema: 1,
    arbitrations: [{project: 'fixture', key: 'hebergement', versions: [ia, ib], decision: 'keep', keep: ib, at: '2026-11-14T09:00:00Z'},
      {project: 'fixture', key: 'auth', versions: [ia, ib], decision: 'value', text: 'OAuth + passkeys', at: '2026-11-14T09:00:00Z'}],
    moves: [{from: 'Projets/Ancien.md', to: moved, sha256: projectSanitizedNote(contents.get(moved), {redactInfrastructure: false}).sha256, at: '2026-11-14T09:00:00Z'}]},
    reception: {fixture: [ib, ia]}, receipts: []};
  const fields = {
    manifestSha256: ['manifest.json', {commit, notes}],
    projectMapSha256: ['project-map.json', {schema_version: 1, approved_commit: commit, projects: [{id: 'fixture', name: 'Recette', notes: [...contents.keys()]}]}],
    policySha256: ['mcp-policy.json', {approved_commit: commit, root_tree: 'd'.repeat(40), withheld_paths: [], nrp}]
  };
  const config = {root, commit, activation: 'b'.repeat(32)};
  for (const [key, [name, data]] of Object.entries(fields)) { const text = JSON.stringify(data); config[key] = sha(text); await writeFile(join(root, name), text); }
  return {config, ia, ib};
}

test('NRP-lite publication record on the real Home MCP path: owner value, kept value, attested move, in-flight revocation', async t => {
  const {config, ib} = await nrpFixtureProfile();
  const indexDirectory = await mkdtemp(join(tmpdir(), 'nomade-home-nrp-index-'));
  t.after(async () => { await rm(indexDirectory, {recursive: true, force: true}); await rm(config.root, {recursive: true, force: true}); });
  const profile = documentaryConfig({documentary: config}, cloud);
  const {owner, start} = documentaryFixture(t);
  let remaining = Infinity;
  const server = await start(profile, {indexDirectory, readProfile: async () => profile, introspect: async (next, request) => --remaining < 0 ? {active: false} : next(request)});
  const bearer = await authorize(client(server), owner, {expectedDocumentary: true});
  const sdk = new Client({name: 'home-nrp-fixture', version: '1'});
  await sdk.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/vault/mcp`), {requestInit: {headers: {Authorization: 'Bearer ' + bearer}}}));
  t.after(() => sdk.close());
  const call = (name, values) => sdk.callTool({name, arguments: values});
  const parsed = result => JSON.parse(result.content[0].text);

  const context = await call('project_get_context', {project_id: 'fixture', budget: 3000});
  assert.equal(context.isError, undefined, context.content[0].text);
  const view = parsed(context);
  const heb = view.decisions.find(d => d.k === 'hebergement'), auth = view.decisions.find(d => d.k === 'auth');
  assert.deepEqual([heb.t, heb.p], ['VPS', 'owner']);
  assert.equal(view.sources[heb.s].path, '01_Inbox/AI_Reports/fixture/r-b.md', 'a kept value cites its real report');
  assert.deepEqual([auth.t, auth.p, auth.s, auth.owner_record], ['OAuth + passkeys', 'owner', undefined, '2026-11-14T09:00:00Z']);
  assert.ok(view.sources.every(x => !x.path.startsWith('nomade:')), 'only real notes are cited');
  assert.ok(!(view.contradictions ?? []).some(c => ['hebergement', 'auth'].includes(c.key)));
  assert.ok(view.superseded.some(d => d.k === 'hebergement' && d.t === 'Raspberry Pi'));
  assert.ok(ib);

  const source = view.sources[heb.s];
  const n3 = await call('project_read_section', {id: source.id, offset: 0, budget: 1200, spent: 100});
  assert.equal(n3.isError, undefined, n3.content[0].text);
  assert.equal(n3.structuredContent, undefined);
  assert.equal(n3.content.length, 1);
  const wrapped = parsed(n3);
  assert.deepEqual(Object.keys(wrapped), ['section']);
  assert.equal(wrapped.section.path, source.path);
  assert.match(wrapped.section.content, /VPS/);
  assert.ok(wrapped.section.tokens.tokens + 100 <= 1200);
  const flat = parsed(await call('project_read_section', {id: source.id, budget: 1200, format: 'flat'}));
  assert.equal(flat.content, wrapped.section.content);
  assert.equal(flat.sha256, wrapped.section.sha256);
  const badFormat = await call('project_read_section', {id: source.id, format: 'invalid'});
  assert.equal(parsed(badFormat).status, 400);
  const missingProject = await call('project_get_context', {project_id:'absent-recipe', budget:1200});
  assert.equal(parsed(missingProject).status, 404);
  assert.equal(parsed(missingProject).error, 'Unknown project');

  const moved = parsed(await call('project_read_section', {id: 'Projets/Ancien.md#_'}));
  assert.deepEqual([moved.kind, moved.to, moved.status], ['moved', 'Projets/Nouveau.md', 'moved']);
  const unknown = await call('project_read_section', {id: 'Projets/Inexistant.md#_'});
  assert.equal(parsed(unknown).status, 404, 'an unattested old path answers like any unknown note');

  // A grant revoked after the request was accepted: refused, owner record or not.
  remaining = 1;
  assert.equal(parsed(await call('project_get_context', {project_id: 'fixture', budget: 3000})).status, 403);
  remaining = 1;
  assert.equal(parsed(await call('project_read_section', {id: 'Projets/Ancien.md#_'})).status, 403);
  remaining = Infinity;
});
