import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,randomBytes,sign} from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import mariadb from 'mariadb';
import {isoCBOR} from '@simplewebauthn/server/helpers';
import {makeOwnerFactor,totpAt} from '../src/owner-factor.mjs';
import {reserveOwnerAttempt,refundOwnerAttempt} from '../src/owner-attempts.mjs';
import {makeOwnerPasskeys} from '../src/owner-passkeys.mjs';
import {homeConnectorIdentity} from '../src/home-connector-identity.mjs';
import {homeAdminIdentity} from '../src/home-admin-wiring.mjs';
import {makeLocalAdminConsole} from '../src/local-admin-console.mjs';
import {makeLocalAuthorization} from '../src/local-authorization.mjs';
import {createOAuthResource} from '../src/oauth-resource.mjs';
import {makeHomeHandlers} from '../src/home-listeners.mjs';
import {makeServer} from '../src/server.mjs';
import {parseHomeSessionRefresh} from '../src/home-session-refresh.mjs';
import {vaultSpecs,ApprovedVaultMemory} from '../src/home-documentary-memory.mjs';
import {createOidcAdapter} from '../src/oidc-adapter.mjs';

// Synthetic data only: no real secret, document, token or GitHub call.
const url=process.env.MARIADB_TEST_URL;
const sha256=s=>createHash('sha256').update(s).digest('hex');
const b64u=n=>randomBytes(n).toString('base64url');
const identity=homeConnectorIdentity('https://owner-auth.example.invalid');
const {host,origin,resource:VAULT_RESOURCE}=identity;
const adminIdentity=homeAdminIdentity(identity,8443);
const claudeRedir='https://claude.ai/api/mcp/auth_callback';
const chatgptRedir='https://chatgpt.com/connector_platform_oauth_redirect';
const cloud={clientId:'nomade-home-chatgpt',redirectUri:chatgptRedir};
const claudeClient={clientId:'nomade-home-claude',redirectUri:claudeRedir,activation:'b'.repeat(32)};
const MIGRATIONS=['001-demo-state.sql','002-sandbox-operations.sql','003-cas-operations.sql','004-oidc-store.sql','005-admin-console.sql','006-owner-factor.sql','007-oidc-revoked-grants.sql','008-agent-missions.sql','009-vault-proposals.sql','010-owner-auth.sql'];

// Minimal software authenticator (ES256, attestation "none").
function makeAuthenticator({rpId=host,uv=true}={}){
 const {privateKey,publicKey}=generateKeyPairSync('ec',{namedCurve:'P-256'});
 const jwk=publicKey.export({format:'jwk'});
 const credId=randomBytes(32);
 let counter=0;
 const cose=isoCBOR.encode(new Map([[1,2],[3,-7],[-1,1],[-2,Buffer.from(jwk.x,'base64url')],[-3,Buffer.from(jwk.y,'base64url')]]));
 const flags=f=>Buffer.from([f|(uv?0x04:0)|0x01]);
 const ctr=n=>{const b=Buffer.alloc(4);b.writeUInt32BE(n);return b;};
 const rpHash=()=>createHash('sha256').update(rpId).digest();
 return {
  id:credId.toString('base64url'),
  create(challenge,clientOrigin=origin){
   const len=Buffer.alloc(2);len.writeUInt16BE(credId.length);
   const authData=Buffer.concat([rpHash(),flags(0x40),ctr(counter),Buffer.alloc(16),len,credId,Buffer.from(cose)]);
   const clientDataJSON=Buffer.from(JSON.stringify({type:'webauthn.create',challenge,origin:clientOrigin,crossOrigin:false}));
   const attestationObject=isoCBOR.encode(new Map([['fmt','none'],['attStmt',new Map()],['authData',authData]]));
   return {id:this.id,rawId:this.id,type:'public-key',clientExtensionResults:{},response:{clientDataJSON:clientDataJSON.toString('base64url'),attestationObject:Buffer.from(attestationObject).toString('base64url'),transports:['internal']}};
  },
  get(challenge,{clientOrigin=origin,keepCounter=false}={}){
   if(!keepCounter)counter++;
   const authData=Buffer.concat([rpHash(),flags(0),ctr(counter)]);
   const clientDataJSON=Buffer.from(JSON.stringify({type:'webauthn.get',challenge,origin:clientOrigin,crossOrigin:false}));
   const signature=sign('sha256',Buffer.concat([authData,createHash('sha256').update(clientDataJSON).digest()]),privateKey);
   return {id:this.id,rawId:this.id,type:'public-key',clientExtensionResults:{},response:{clientDataJSON:clientDataJSON.toString('base64url'),authenticatorData:authData.toString('base64url'),signature:signature.toString('base64url')}};
  }
 };
}

test('Home owner authentication on MariaDB: client isolation, refresh, attempt limiter and passkeys',{skip:!url},async()=>{
 const u=new URL(url);
 const pool=mariadb.createPool({host:u.hostname,port:Number(u.port||3306),user:decodeURIComponent(u.username),password:decodeURIComponent(u.password),database:u.pathname.slice(1),connectionLimit:8,timezone:'Z'});
 const apps=[], privatePorts=new Map();
 try{
  for(const f of MIGRATIONS){
   const sql=(await fs.readFile(new URL('../db/'+f,import.meta.url),'utf8')).replace(/^--.*$/gm,'');
   for(const stmt of sql.split(';').map(s=>s.trim()).filter(Boolean))await pool.query(stmt);
  }
  for(const t of ['aimh_oidc_store','aimh_oidc_revoked_grants','aimh_admin_sessions','aimh_admin_login_limit','aimh_owner_attempts','aimh_owner_passkeys','aimh_webauthn_challenges'])await pool.query('DELETE FROM '+t);
  await pool.query('UPDATE aimh_owner_factor SET last_step=0 WHERE id=1');

  const ownerCred=b64u(32),adminTok=b64u(32),totpKey=randomBytes(20);
  const {privateKey:jwksPriv}=generateKeyPairSync('rsa',{modulusLength:2048});
  const jwk=jwksPriv.export({format:'jwk'});jwk.kid='owner-auth-k1';jwk.use='sig';jwk.alg='RS256';
  const introspectionClientId='fixture-introspection',introspectionClientSecret=b64u(32);
  const secondFactor=makeOwnerFactor({pool,secret:totpKey});
  const baseAuth={pool,port:443,clientId:'local-fixture',redirectUri:'http://127.0.0.1:18950/callback',scopes:['mcp:read'],secure:true,acceptRequest:()=>true,
   ownerCredentialHash:sha256(ownerCred),encryptionKey:randomBytes(32),cookieKey:b64u(32),csrfKey:randomBytes(32),jwks:{keys:[jwk]},
   introspectionClientId,introspectionClientSecret,homeConnectorOrigin:origin,homeChatGptClient:cloud,homeDocumentConsent:'a'.repeat(64),secondFactor};
  const Adapter=createOidcAdapter({pool,encryptionKey:baseAuth.encryptionKey,protectGrantRevocation:true});
  const revoke=async (kind,token)=>{
   const row=await new Adapter(kind).find(token);
   assert.ok(row?.grantId);
   await Adapter.revokeFamilyByGrantRef(sha256(row.grantId));
  };
  async function start({enableClaude=false,sessionRefresh,passkeysEnabled=false}={}){
   if(typeof passkeysEnabled!=='boolean')throw Error('Invalid passkey fixture flag');
   const claude=enableClaude?claudeClient:null;
   const refresh=parseHomeSessionRefresh(sessionRefresh,{chatgpt:cloud,claude});
   const passkeys=passkeysEnabled?makeOwnerPasskeys({pool,rpID:host,origin}):null;
   const auth=makeLocalAuthorization({...baseAuth,ui:true,passkeys,homeSessionRefresh:refresh,
    ...(claude?{homeClaudeClient:claude,homeClaudeConsent:'c'.repeat(64)}:{})});
   const readers=new Map([[cloud.clientId,{id:'nomade-chatgpt-reader',scopes:['mcp:read']}]]);
   if(claude)readers.set(claude.clientId,{id:'nomade-claude-reader',scopes:['mcp:read']});
   const oauth=createOAuthResource({issuer:auth.issuer,homeConnectorOrigin:origin,secure:true,vaultResource:true,account:'owner',
    introspectionClientId,introspectionClientSecret,internalIntrospect:auth.introspect,clients:readers});
   const memory=new ApprovedVaultMemory({commit:'c'.repeat(40),notes:new Map()},{readerIds:[...readers.values()].map(reader=>reader.id)});
   const gateway=makeServer({hosts:new Set([identity.host]),origin,vaultOnly:true,memory,toolSpecs:vaultSpecs,authenticateRequest:oauth.authenticate,resourceMetadata:oauth.metadata});
   const adminPasskeys=passkeysEnabled?makeOwnerPasskeys({pool,rpID:host,origin:adminIdentity.origin}):null;
   const adminConsole=makeLocalAdminConsole({pool,port:adminIdentity.port,secure:true,publicHost:adminIdentity.host,
    acceptRequest:()=>true,secondFactor,passkeys:adminPasskeys,adminTokenHash:sha256(adminTok)});
   const admin={handles:path=>path.startsWith('/admin'),handle:adminConsole.server.listeners('request')[0]};
   const handlers=makeHomeHandlers({identity,adminIdentity,admin,mcp:gateway.listeners('request')[0],auth:auth.server.listeners('request')[0],globalLimit:{take:()=>0}});
   const listen=async handler=>{
    const server=http.createServer((req,res)=>{req.socket.encrypted=true;req.socket.servername=host;handler(req,res);});
    await new Promise(r=>server.listen(0,'127.0.0.1',r));apps.push(server);return server.address().port;
   };
   const port=await listen(handlers.publicHandler);
   privatePorts.set(port,await listen(handlers.adminHandler));
   return port;
  }
  const send=(port,path,{method='GET',headers={},body=null,onPublic=false}={})=>new Promise((resolve,reject)=>{
   const isAdmin=!onPublic&&path.startsWith('/admin');
   if(isAdmin&&headers.Origin===origin)headers={...headers,Origin:adminIdentity.origin};
   const req=http.request({host:'127.0.0.1',port:isAdmin?privatePorts.get(port):port,path,method,headers:{Host:isAdmin?adminIdentity.host:host,Connection:'close',...headers}},res=>{const c=[];res.on('data',x=>c.push(x));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text:Buffer.concat(c).toString('utf8')}));});
   req.on('error',reject);if(body!==null)req.write(body);req.end();
  });
  const merge=(jar,h)=>{for(const c of [].concat(h['set-cookie']||[])){const [pair]=c.split(';');const i=pair.indexOf('=');if(i>0){const k=pair.slice(0,i).trim(),v=pair.slice(i+1).trim();if(!v||/Max-Age=0/i.test(c))jar.delete(k);else jar.set(k,v);}}};
  const cookies=jar=>[...jar.entries()].map(([k,v])=>k+'='+v).join('; ');
  const form=(jar,body)=>({method:'POST',headers:{Origin:origin,'Sec-Fetch-Site':'same-origin',Cookie:cookies(jar),'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(body).toString()});
  const jsonPost=(jar,csrf,body,o=origin)=>({method:'POST',headers:{Origin:o,'Sec-Fetch-Site':'same-origin',Cookie:cookies(jar),'Content-Type':'application/json','X-AIMH-CSRF':csrf},body:JSON.stringify(body)});
  let step=Math.floor(Date.now()/30000)-40;
  const nextOtp=async()=>{step++;await pool.query('UPDATE aimh_owner_factor SET last_step=? WHERE id=1',[step-2]);return totpAt(totpKey,Math.floor(Date.now()/30000));};
  const csrfOf=html=>html.match(/name="csrf" value="([a-f0-9]{64})"/)?.[1];

  // Authorization code flow. login: 'secret' | 'passkey'; consent sends no secret.
  async function authorize(port,{clientId,redirectUri,scope,resource=VAULT_RESOURCE,prompt,pkce=true,login='secret',authenticator,expectConsentText}){
   const verifier=b64u(32);
   const q=new URLSearchParams({client_id:clientId,redirect_uri:redirectUri,response_type:'code',scope,state:b64u(8)});
   if(pkce){q.set('code_challenge',createHash('sha256').update(verifier).digest('base64url'));q.set('code_challenge_method','S256');}
   if(resource)q.set('resource',resource);
   if(prompt)q.set('prompt',prompt);
   const jar=new Map();
   const r1=await send(port,'/auth?'+q);merge(jar,r1.headers);
   if(r1.status!==303||!r1.headers.location.startsWith('/interaction/'))return {stage:'start',location:r1.headers.location,status:r1.status};
   const loginPath=r1.headers.location;
   const g1=await send(port,loginPath,{headers:{Cookie:cookies(jar)}});
   let next;
   if(login==='passkey'){
    assert.match(g1.text,/Sign in with a passkey/);
    const csp=g1.headers['content-security-policy'];assert.match(csp,/script-src 'nonce-[A-Za-z0-9_-]+'/);assert.doesNotMatch(csp,/unsafe-eval|script-src[^;]*unsafe-inline/);
    const token=g1.text.match(/data-csrf="([a-f0-9]{64})"/)[1];
    const o=await send(port,loginPath+'/passkey/options',jsonPost(jar,token,{}));
    assert.equal(o.status,200);
    const opts=JSON.parse(o.text);assert.equal(opts.rpId,host);assert.equal(opts.userVerification,'required');
    const v=await send(port,loginPath+'/passkey/verify',jsonPost(jar,token,{response:authenticator.get(opts.challenge)}));
    if(v.status!==200)return {stage:'passkey',status:v.status};
    merge(jar,v.headers);next=JSON.parse(v.text).redirect;
   }else{
    const p1=await send(port,loginPath,form(jar,{csrf:csrfOf(g1.text),credential:ownerCred,otp:await nextOtp(),decision:'allow'}));
    if(p1.status!==303)return {stage:'login',status:p1.status};
    merge(jar,p1.headers);next=p1.headers.location;
   }
   const r2=await send(port,new URL(next,origin).pathname,{headers:{Cookie:cookies(jar)}});merge(jar,r2.headers);
   const consentPath=r2.headers.location;
   assert.ok(consentPath.startsWith('/interaction/'));
   const g2=await send(port,consentPath,{headers:{Cookie:cookies(jar)}});
   assert.ok(g2.text.includes(clientId));
   assert.match(g2.headers['content-security-policy'],/style-src 'self'; img-src 'self'/);
   assert.match(g2.text,/nomade-access-logo\.png/);
   assert.doesNotMatch(g2.text,/name="credential"/,'recent owner login: consent must not ask the secret again');
   if(expectConsentText)assert.match(g2.text,expectConsentText);
   const p2=await send(port,consentPath,form(jar,{csrf:csrfOf(g2.text),decision:'allow'}));
   merge(jar,p2.headers);
   const r3=await send(port,new URL(p2.headers.location).pathname,{headers:{Cookie:cookies(jar)}});
   const back=new URL(r3.headers.location);
   assert.equal(back.origin+back.pathname,redirectUri);
   const code=back.searchParams.get('code');assert.ok(code);
   const body=new URLSearchParams({grant_type:'authorization_code',client_id:clientId,code,redirect_uri:redirectUri,code_verifier:verifier});
   if(resource)body.set('resource',resource);
   const rt=await send(port,'/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:body.toString()});
   return {stage:'token',status:rt.status,data:JSON.parse(rt.text)};
  }
  const refresh=(port,clientId,rt)=>send(port,'/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'refresh_token',client_id:clientId,refresh_token:rt}).toString()}).then(r=>({status:r.status,data:JSON.parse(r.text)}));
  const mcp=(port,path,tokenValue,method='tools/list',params={})=>send(port,path,{method:'POST',headers:{Authorization:'Bearer '+tokenValue,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});

  // === 1. Claude client is opt-in: unknown unless enableClaude ===
  const offPort=await start({});
  const unregisteredQuery=new URLSearchParams({client_id:'unregistered-fixture',redirect_uri:cloud.redirectUri,response_type:'code',state:'fictional-state-marker'});
  const unregistered=await send(offPort,'/auth?'+unregisteredQuery);
  assert.equal(unregistered.status,400);
  assert.match(unregistered.text,/invalid_client/);
  assert.match(unregistered.text,/nomade-access-logo\.png/);
  assert.doesNotMatch(unregistered.text,/fictional-state-marker/);
  assert.equal((await send(offPort,'/admin/ui/app.css',{onPublic:true})).status,200);
  assert.equal((await send(offPort,'/admin/ui/assets/nomade-access-logo.png',{onPublic:true})).headers['content-type'],'image/png');
  assert.equal((await send(offPort,'/admin/api/overview',{onPublic:true})).status,404);
  const off=await authorize(offPort,{clientId:'nomade-home-claude',redirectUri:claudeRedir,scope:'mcp:read'});
  assert.equal(off.stage,'start');assert.notEqual(off.status,303);

  // === 2. Claude enabled (no refresh policy): exact redirect, PKCE, audience, scopes, isolation ===
  const port=await start({enableClaude:true});
  for(const bad of [
   {redirectUri:'https://claude.ai/api/mcp/auth_callback/'},
   {redirectUri:'https://claude.ai/api/mcp/auth_callback?x=1'},
   {redirectUri:'https://evil.example/api/mcp/auth_callback'},
   {pkce:false},
   {resource:origin+'/mcp'},
   {scope:'mcp:read mcp:propose'},
   {scope:'mcp:handoff'}
  ]){
   const r=await authorize(port,{clientId:'nomade-home-claude',redirectUri:claudeRedir,scope:'mcp:read',...bad});
   assert.notEqual(r.stage,'token',JSON.stringify(bad)+' '+JSON.stringify(r.data));
  }
  // offline_access from a client without refresh policy is dropped by the provider
  // (no refresh_token_grant): the connection still works, read-only, without refresh.
  const noPolicy=await authorize(port,{clientId:'nomade-home-claude',redirectUri:claudeRedir,scope:'openid offline_access mcp:read',prompt:'consent'});
  assert.equal(noPolicy.status,200);assert.equal(noPolicy.data.refresh_token,undefined);
  assert.ok(!String(noPolicy.data.scope).includes('offline_access'));
  const claude=await authorize(port,{clientId:'nomade-home-claude',redirectUri:claudeRedir,scope:'mcp:read',resource:undefined});
  assert.equal(claude.status,200);assert.ok(claude.data.access_token);assert.equal(claude.data.refresh_token,undefined);
  assert.equal(claude.data.expires_in,900);
  const tools=JSON.parse((await mcp(port,'/vault/mcp',claude.data.access_token)).text).result.tools.map(t=>t.name).sort();
  assert.deepEqual(tools,['vault_bootstrap_memory','vault_list_notes','vault_read_note','vault_search']);
  assert.equal((await mcp(port,'/mcp',claude.data.access_token)).status,404);
  const chat=await authorize(port,{clientId:'nomade-home-chatgpt',redirectUri:chatgptRedir,scope:'openid mcp:read'});
  assert.equal(chat.status,200);
  const rev=await send(port,'/token/revocation',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:'nomade-home-claude',token:claude.data.access_token}).toString()});
  assert.equal(rev.status,404,'Home grant revocation is owner-local');
  await revoke('AccessToken',claude.data.access_token);
  assert.equal((await mcp(port,'/vault/mcp',claude.data.access_token)).status,401);
  assert.equal((await mcp(port,'/vault/mcp',chat.data.access_token)).status,200,'revoking Claude must not affect ChatGPT');

  // === 3. Attempt limiter: successes do not count, failures do, scopes are separate ===
  await pool.query('DELETE FROM aimh_owner_attempts');
  for(let i=0;i<7;i++){const r=await authorize(port,{clientId:'nomade-home-claude',redirectUri:claudeRedir,scope:'mcp:read'});assert.equal(r.status,200,'success #'+i);}
  const now=Math.floor(Date.now()/1000);
  const held=[];for(let i=0;i<5;i++)held.push(await reserveOwnerAttempt(pool,now,'oauth'));
  assert.ok(held.every(Boolean));
  assert.equal(await reserveOwnerAttempt(pool,now,'oauth'),null,'6th concurrent failure blocked');
  assert.ok(await reserveOwnerAttempt(pool,now,'passkey'),'passkey scope independent');
  assert.ok(await reserveOwnerAttempt(pool,now,'admin'),'admin scope independent');
  const blocked=await authorize(port,{clientId:'nomade-home-claude',redirectUri:claudeRedir,scope:'mcp:read'});
  assert.equal(blocked.stage,'login');assert.equal(blocked.status,429);
  await refundOwnerAttempt(pool,held[0]);
  assert.ok(await reserveOwnerAttempt(pool,now,'oauth'));
  const parallel=await Promise.all(Array.from({length:8},()=>reserveOwnerAttempt(pool,now+1000,'oauth')));
  assert.equal(parallel.filter(Boolean).length,5,'atomic under concurrency');
  await pool.query('DELETE FROM aimh_owner_attempts');

  // === 4. Per-client refresh policy for Claude (explicit offline_access and consent) ===
  const policy={claude:{chainSeconds:30*86400,idleSeconds:7*86400}};
  const rPort=await start({enableClaude:true,sessionRefresh:policy});
  const t1=await authorize(rPort,{clientId:'nomade-home-claude',redirectUri:claudeRedir,scope:'openid offline_access mcp:read',prompt:'consent',expectConsentText:/renewal is limited to 30 days, ending after 7 days of inactivity/});
  assert.equal(t1.status,200);assert.ok(t1.data.refresh_token);
  const ttlRows=await pool.query("SELECT expires_at FROM aimh_oidc_store WHERE kind='RefreshToken' ORDER BY expires_at DESC LIMIT 1");
  const ttl=Number(ttlRows[0].expires_at)-Math.floor(Date.now()/1000);
  assert.ok(ttl<=7*86400&&ttl>7*86400-60,'refresh token lives at most the inactivity bound');
  const grantRows=await pool.query("SELECT expires_at FROM aimh_oidc_store WHERE kind='Grant' ORDER BY expires_at DESC LIMIT 1");
  assert.ok(Number(grantRows[0].expires_at)-Math.floor(Date.now()/1000)<=30*86400,'grant bounded by the chain');
  const t2=await refresh(rPort,'nomade-home-claude',t1.data.refresh_token);
  assert.equal(t2.status,200);assert.notEqual(t2.data.refresh_token,t1.data.refresh_token,'rotation');
  assert.equal((await mcp(rPort,'/vault/mcp',t2.data.access_token)).status,200);
  assert.equal((await mcp(rPort,'/mcp',t2.data.access_token)).status,404,'there is no legacy Sandbox route on the Home listener');
  // Replay of the consumed token revokes the whole family, including the new one.
  assert.equal((await refresh(rPort,'nomade-home-claude',t1.data.refresh_token)).status,400);
  assert.equal((await refresh(rPort,'nomade-home-claude',t2.data.refresh_token)).status,400);
  assert.equal((await mcp(rPort,'/vault/mcp',t2.data.access_token)).status,401);
  // Concurrent refresh (two surfaces): at most one wins, and the family ends revoked.
  const t3=await authorize(rPort,{clientId:'nomade-home-claude',redirectUri:claudeRedir,scope:'openid offline_access mcp:read',prompt:'consent'});
  const race=await Promise.all([refresh(rPort,'nomade-home-claude',t3.data.refresh_token),refresh(rPort,'nomade-home-claude',t3.data.refresh_token)]);
  assert.ok(race.filter(r=>r.status===200).length<=1);
  // Wrong client and cross-client revocation are refused; the owning client can revoke.
  const t4=await authorize(rPort,{clientId:'nomade-home-claude',redirectUri:claudeRedir,scope:'openid offline_access mcp:read',prompt:'consent'});
  assert.equal((await refresh(rPort,'nomade-home-chatgpt',t4.data.refresh_token)).status,400);
  await revoke('RefreshToken',t4.data.refresh_token);
  assert.equal((await refresh(rPort,'nomade-home-claude',t4.data.refresh_token)).status,400);
  // Restart: a new process on the same database keeps a valid chain.
  const t5=await authorize(rPort,{clientId:'nomade-home-claude',redirectUri:claudeRedir,scope:'openid offline_access mcp:read',prompt:'consent'});
  const rPort2=await start({enableClaude:true,sessionRefresh:policy});
  assert.equal((await refresh(rPort2,'nomade-home-claude',t5.data.refresh_token)).status,200);
  // Other clients never receive a refresh token.
  const chatNoRt=await authorize(rPort,{clientId:'nomade-home-chatgpt',redirectUri:chatgptRedir,scope:'openid mcp:read'});
  assert.equal(chatNoRt.data.refresh_token,undefined);
  // Policy with default requireOfflineAccess:true: no refresh without offline_access.
  const strictPort=await start({enableClaude:true,sessionRefresh:{claude:{chainSeconds:86400,idleSeconds:86400}}});
  const strict=await authorize(strictPort,{clientId:'nomade-home-claude',redirectUri:claudeRedir,scope:'mcp:read'});
  assert.equal(strict.data.refresh_token,undefined);
  const strictOk=await authorize(strictPort,{clientId:'nomade-home-claude',redirectUri:claudeRedir,scope:'openid offline_access mcp:read',prompt:'consent'});
  assert.ok(strictOk.data.refresh_token);
  for(const bad of [
   {claude:{chainSeconds:31*86400,idleSeconds:86400}},
   {claude:{chainSeconds:86400,idleSeconds:172800}},
   {antigravity:{chainSeconds:86400,idleSeconds:86400}},
   {unknown:{chainSeconds:86400,idleSeconds:86400}},
   {claude:{chainSeconds:86400,idleSeconds:86400,extra:1}}
  ])assert.throws(()=>parseHomeSessionRefresh(bad,{chatgpt:cloud,claude:claudeClient}));

  // === 5. Passkeys: enrollment after recent secret+TOTP admin login, mobile re-login without secret ===
  const pPort=await start({enableClaude:true,sessionRefresh:policy,passkeysEnabled:true});
  const adminJar=new Map();
  const loginRes=await send(pPort,'/admin/login',form(adminJar,{credential:adminTok,otp:await nextOtp()}));
  assert.equal(loginRes.status,303);merge(adminJar,loginRes.headers);
  const adminPage=await send(pPort,'/admin',{headers:{Cookie:cookies(adminJar)}});
  assert.match(adminPage.text,/Ajouter une passkey/);
  const adminCsrf=adminPage.text.match(/data-csrf="([a-f0-9]{64})"/)[1];
  assert.equal((await send(pPort,'/admin/passkeys/options',jsonPost(adminJar,'0'.repeat(64),{}))).status,403,'CSRF header required');
  assert.equal((await send(pPort,'/admin/passkeys/options',jsonPost(new Map(),adminCsrf,{}))).status,403,'session required');
  const phone=makeAuthenticator();
  const enroll=async(auth,{clientOrigin=adminIdentity.origin,label='telephone'}={})=>{
   const o=JSON.parse((await send(pPort,'/admin/passkeys/options',jsonPost(adminJar,adminCsrf,{}))).text);
   assert.equal(o.rp.id,host);assert.equal(o.authenticatorSelection.userVerification,'required');
   return send(pPort,'/admin/passkeys/verify',jsonPost(adminJar,adminCsrf,{response:auth.create(o.challenge,clientOrigin),label}));
  };
  assert.equal((await enroll(makeAuthenticator(),{clientOrigin:'https://evil.example'})).status,400,'wrong origin');
  assert.equal((await enroll(makeAuthenticator({rpId:'evil.example'}))).status,400,'wrong RP ID');
  assert.equal((await enroll(makeAuthenticator({uv:false}))).status,400,'user verification required');
  assert.equal((await enroll(phone)).status,200);
  assert.equal((await pool.query('SELECT COUNT(*) n FROM aimh_owner_passkeys WHERE revoked_at IS NULL'))[0].n,1n);
  // Challenge single use: replaying a consumed registration challenge fails.
  const oReuse=JSON.parse((await send(pPort,'/admin/passkeys/options',jsonPost(adminJar,adminCsrf,{}))).text);
  const second=makeAuthenticator();
  assert.equal((await send(pPort,'/admin/passkeys/verify',jsonPost(adminJar,adminCsrf,{response:second.create(oReuse.challenge,adminIdentity.origin),label:'pc'}))).status,200);
  assert.equal((await send(pPort,'/admin/passkeys/verify',jsonPost(adminJar,adminCsrf,{response:makeAuthenticator().create(oReuse.challenge,adminIdentity.origin),label:'x'}))).status,400);
  // Enrollment window: an older session cannot add a passkey.
  await pool.query('UPDATE aimh_admin_sessions SET expires_at=expires_at-700');
  assert.equal((await send(pPort,'/admin/passkeys/options',jsonPost(adminJar,adminCsrf,{}))).status,401);

  // Mobile: sign in with the passkey only, consent without the secret, refresh issued.
  const mobile=await authorize(pPort,{clientId:'nomade-home-claude',redirectUri:claudeRedir,scope:'openid offline_access mcp:read',prompt:'consent',login:'passkey',authenticator:phone});
  assert.equal(mobile.status,200);assert.ok(mobile.data.access_token);assert.ok(mobile.data.refresh_token);
  assert.equal((await mcp(pPort,'/vault/mcp',mobile.data.access_token)).status,200);
  // Assertion replay with an unchanged counter is refused.
  const replay=await authorize(pPort,{clientId:'nomade-home-claude',redirectUri:claudeRedir,scope:'mcp:read',login:'passkey',authenticator:{get:c=>phone.get(c,{keepCounter:true})}});
  assert.equal(replay.stage,'passkey');assert.equal(replay.status,401);
  // Wrong origin assertion refused.
  const wrongOrigin=await authorize(pPort,{clientId:'nomade-home-claude',redirectUri:claudeRedir,scope:'mcp:read',login:'passkey',authenticator:{get:c=>phone.get(c,{clientOrigin:'https://evil.example'})}});
  assert.equal(wrongOrigin.status,401);
  // Secret + TOTP fallback still works with passkeys enabled.
  assert.equal((await authorize(pPort,{clientId:'nomade-home-claude',redirectUri:claudeRedir,scope:'mcp:read'})).status,200);
  // Revocation from a fresh admin session; the revoked passkey no longer signs in.
  const adminJar2=new Map();
  const l2=await send(pPort,'/admin/login',form(adminJar2,{credential:adminTok,otp:await nextOtp()}));merge(adminJar2,l2.headers);
  const page2=await send(pPort,'/admin',{headers:{Cookie:cookies(adminJar2)}});
  const ids=[...page2.text.matchAll(/name="id" value="([a-f0-9]{16})"/g)].map(m=>m[1]);
  assert.equal(ids.length,2);
  const phoneId=sha256(phone.id).slice(0,16);assert.ok(ids.includes(phoneId));
  const revokedPasskey=await send(pPort,'/admin/passkeys/revoke',form(adminJar2,{csrf:csrfOf(page2.text),id:phoneId}));
  assert.equal(revokedPasskey.status,303);
  assert.equal((await pool.query('SELECT COUNT(*) n FROM aimh_owner_passkeys'))[0].n,2n,'revoked passkey is marked, not deleted');
  const afterRevoke=await authorize(pPort,{clientId:'nomade-home-claude',redirectUri:claudeRedir,scope:'mcp:read',login:'passkey',authenticator:phone});
  assert.equal(afterRevoke.status,401);
 }finally{
  for(const server of apps){server.closeAllConnections?.();await new Promise(r=>server.close(r));}
  await pool.end();
 }
});
