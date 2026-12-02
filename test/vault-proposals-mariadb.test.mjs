import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,randomBytes} from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import mariadb from 'mariadb';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {VaultProposalJournal,MAX_PROPOSAL_BYTES} from '../src/vault-proposals.mjs';
import {makeOwnerFactor,totpAt} from '../src/owner-factor.mjs';
import {homeConnectorIdentity} from '../src/home-connector-identity.mjs';
import {homeProposeConfig,HOME_PROPOSERS} from '../src/home-propose-profile.mjs';
import {makeLocalAuthorization} from '../src/local-authorization.mjs';
import {createOAuthResource} from '../src/oauth-resource.mjs';
import {buildHomeProposer} from '../src/home-propose-wiring.mjs';
import {makeHomeHandlers} from '../src/home-listeners.mjs';
import {makeServer} from '../src/server.mjs';
import {ApprovedVaultMemory,vaultSpecs} from '../src/home-documentary-memory.mjs';
import {createOidcAdapter} from '../src/oidc-adapter.mjs';

const hash=(a,b)=>createHash(a).update(b).digest('hex');
const sha256=s=>hash('sha256',s);
const b64u=n=>randomBytes(n).toString('base64url');
const url=process.env.MARIADB_TEST_URL;

test('Home proposals on MariaDB (OAuth, isolation, pagination, concurrency, replay, revocation)',{skip:!url},async t=>{
 const u=new URL(url);
 const poolOpts={host:u.hostname,port:Number(u.port||3306),user:decodeURIComponent(u.username),password:decodeURIComponent(u.password),database:u.pathname.slice(1),connectionLimit:5,timezone:'Z'};
 const pool=mariadb.createPool(poolOpts);
 const pool2=mariadb.createPool(poolOpts);
 try{
  const identity=homeConnectorIdentity('https://proposals.example.invalid');
  const {host,origin:baseUrl}=identity;
  const cloud={clientId:'nomade-home-chatgpt',redirectUri:'https://chatgpt.com/connector_platform_oauth_redirect'};
  const anti={clientId:'nomade-home-antigravity',redirectUri:'https://antigravity.google/oauth-callback',activation:'b'.repeat(32)};
  const ownerCred=b64u(32),totpKey=randomBytes(32),encKey=randomBytes(32);
  const {privateKey:jwksPriv}=generateKeyPairSync('rsa',{modulusLength:2048});
  const jwk=jwksPriv.export({format:'jwk'});jwk.kid='prop-e2e-k1';jwk.use='sig';jwk.alg='RS256';

  // Apply all migrations 001..009 twice (verifying idempotence)
  const migrations=['001-demo-state.sql','002-sandbox-operations.sql','003-cas-operations.sql','004-oidc-store.sql','005-admin-console.sql','006-owner-factor.sql','007-oidc-revoked-grants.sql','008-agent-missions.sql','009-vault-proposals.sql','010-owner-auth.sql'];
  for(let pass=0;pass<2;pass++){
   for(const f of migrations){
    const sql=(await fs.readFile(new URL('../db/'+f,import.meta.url),'utf8')).replace(/^--.*$/gm,'');
    for(const stmt of sql.split(';').map(s=>s.trim()).filter(Boolean))await pool.query(stmt);
   }
  }
  await pool.query('DELETE FROM aimh_oidc_store');
  await pool.query('DELETE FROM aimh_admin_login_limit');await pool.query('DELETE FROM aimh_owner_attempts');
  await pool.query('DELETE FROM aimh_vault_proposals');
  await pool.query('INSERT INTO aimh_owner_factor (id,last_step) VALUES (1,0) ON DUPLICATE KEY UPDATE last_step=0');

  const repo=await fs.mkdtemp(join(tmpdir(),'nomade-proposals-git-'));
  t.after(()=>fs.rm(repo,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',['-C',repo,'-c','core.autocrlf=false','-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],{encoding:'utf8'}).trim();
  git('init','-q');
  await fs.mkdir(join(repo,'01_Inbox','AI_Proposals'),{recursive:true});
  await fs.writeFile(join(repo,'01_Inbox','AI_Proposals','existing-note.md'),'# Approved fixture\n');
  git('add','-A'); git('commit','-qm','Approved fixture');
  const commit=git('rev-parse','HEAD'),rootTree=git('rev-parse','HEAD^{tree}');
  const readPath='/vault/mcp', proposalPath='/vault/propose/mcp';
  const documentConsent='a'.repeat(64),introId='introspection-resource',introSecret=b64u(32);
  const authOptions={pool,port:443,clientId:'local-fixture',redirectUri:'http://127.0.0.1:18950/callback',scopes:['mcp:read'],secure:true,acceptRequest:()=>true,
   ownerCredentialHash:sha256(ownerCred),encryptionKey:encKey,cookieKey:b64u(32),csrfKey:randomBytes(32),jwks:{keys:[jwk]},
   introspectionClientId:introId,introspectionClientSecret:introSecret,secondFactor:makeOwnerFactor({pool,secret:totpKey}),
   homeConnectorOrigin:identity.origin,homeChatGptClient:cloud,homeDocumentConsent:documentConsent,homeAntigravityClient:anti,homeAntigravityConsent:'b'.repeat(64)};
  const makeApp=enabled=>{
   const profile=homeProposeConfig(enabled?{propose:{enabled:true,store:'mariadb',documentaryConsent:documentConsent,policyVersion:'test',maxDrafts:20,identities:['chatgpt','antigravity']}}:{},cloud,{consent:documentConsent},{antigravity:anti});
   const auth=makeLocalAuthorization({...authOptions,...(profile?{homeProposeClients:profile.proposers.map(p=>({clientId:p.client,consent:profile.consentFor(documentConsent,p.who)}))}:{})});
   const readers=new Map([[cloud.clientId,{id:'nomade-chatgpt-reader',scopes:['mcp:read']}],[anti.clientId,{id:'nomade-antigravity-reader',scopes:['mcp:read'] }]]);
   const oauth=createOAuthResource({issuer:auth.issuer,introspectionClientId:introId,introspectionClientSecret:introSecret,clients:readers,account:'owner',
    secure:true,vaultResource:true,internalIntrospect:auth.introspect,homeConnectorOrigin:identity.origin});
   const memory=new ApprovedVaultMemory({commit,notes:new Map()},{readerIds:[...readers.values()].map(reader=>reader.id)});
   const read=makeServer({hosts:new Set([host]),origin:identity.origin,vaultOnly:true,memory,toolSpecs:vaultSpecs,authenticateRequest:oauth.authenticate,resourceMetadata:oauth.metadata});
   const proposer=profile&&buildHomeProposer({profile,identity,authorization:auth,introspection:{clientId:introId,clientSecret:introSecret},pool,encryptionKey:encKey,
    repoDir:repo,current:()=>({commit,rootTree}),generationConsent:()=>documentConsent});
   const handlers=makeHomeHandlers({identity,mcp:read.listeners('request')[0],proposer,auth:auth.server.listeners('request')[0],globalLimit:{take:()=>0}});
   return {server:http.createServer((req,res)=>{req.socket.encrypted=true;req.socket.servername=identity.rpID;handlers.publicHandler(req,res);})};
  };

  const send=(port,p,{method='GET',headers={},body=null}={})=>new Promise((resolve,reject)=>{
   const req=http.request({host:'127.0.0.1',port,path:p,method,headers:{Host:host,Connection:'close',...headers}},res=>{
    const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text:Buffer.concat(chunks).toString('utf8')}));
   });
   req.on('error',reject);if(body!==null)req.write(body);req.end();
  });

  // 1. Disabled by default: metadata advertises ONLY mcp:read
  const offApp=makeApp(false);
  await new Promise(r=>offApp.server.listen(0,'127.0.0.1',r));
  const offPort=offApp.server.address().port;
  try{
   const mOff=JSON.parse((await send(offPort,'/.well-known/oauth-protected-resource/vault/mcp')).text);
   assert.deepEqual(mOff.scopes_supported,['mcp:read']);
   assert.equal((await send(offPort,'/.well-known/oauth-protected-resource/vault/propose/mcp')).status,404);
  }finally{
   offApp.server.closeAllConnections?.();
   await new Promise(r=>offApp.server.close(r));
  }

  const app=makeApp(true);
  await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
  const port=app.server.address().port;

  function mergeCookies(jar,hdrs){
   const set=hdrs['set-cookie']||[];
   for(const c of (Array.isArray(set)?set:[set])){
    const [pair]=c.split(';');const i=pair.indexOf('=');
    if(i>0){const k=pair.slice(0,i).trim(),v=pair.slice(i+1).trim();if(!v||/Max-Age=0/i.test(c))jar.delete(k);else jar.set(k,v);}
   }
  }
  const cookieStr=jar=>[...jar.entries()].map(([k,v])=>`${k}=${v}`).join('; ');

  async function authFlow({clientId,redirectUri,scope,resource}){
   const verifier=b64u(32),challenge=createHash('sha256').update(verifier).digest('base64url');
   const q=new URLSearchParams({client_id:clientId,redirect_uri:redirectUri,response_type:'code',scope,resource,code_challenge:challenge,code_challenge_method:'S256',state:b64u(8)});
   const jar=new Map();
   const r1=await send(port,'/auth?'+q.toString());
   mergeCookies(jar,r1.headers);
   if(r1.status!==303||!r1.headers.location?.startsWith('/interaction/'))return {stage:'start',res:r1};
   const loginPath=r1.headers.location;
   const g1=await send(port,loginPath,{headers:{Cookie:cookieStr(jar)}});
   const csrf1=g1.text.match(/name="csrf" value="([a-f0-9]{64})"/)[1];
   await pool.query('UPDATE aimh_owner_factor SET last_step=0 WHERE id=1');
   await pool.query('DELETE FROM aimh_admin_login_limit');await pool.query('DELETE FROM aimh_owner_attempts');
   const p1=await send(port,loginPath,{
    method:'POST',
    headers:{Origin:baseUrl,'Sec-Fetch-Site':'same-origin',Cookie:cookieStr(jar),'Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({csrf:csrf1,credential:ownerCred,otp:totpAt(totpKey,Math.floor(Date.now()/30000)),decision:'allow'}).toString()
   });
   mergeCookies(jar,p1.headers);
   const r2=await send(port,new URL(p1.headers.location).pathname,{headers:{Cookie:cookieStr(jar)}});
   mergeCookies(jar,r2.headers);
   if(!r2.headers.location?.startsWith('/interaction/'))return {stage:'post-login',res:r2};
   const consentPath=r2.headers.location;
   const g2=await send(port,consentPath,{headers:{Cookie:cookieStr(jar)}});
   const csrf2=g2.text.match(/name="csrf" value="([a-f0-9]{64})"/)[1];
   const p2=await send(port,consentPath,{
    method:'POST',
    headers:{Origin:baseUrl,'Sec-Fetch-Site':'same-origin',Cookie:cookieStr(jar),'Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({csrf:csrf2,credential:ownerCred,decision:'allow'}).toString()
   });
   mergeCookies(jar,p2.headers);
   const r3=await send(port,new URL(p2.headers.location).pathname,{headers:{Cookie:cookieStr(jar)}});
   const code=new URL(r3.headers.location).searchParams.get('code');
   const rt=await send(port,'/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'authorization_code',client_id:clientId,code,redirect_uri:redirectUri,code_verifier:verifier,resource}).toString()});
   return {stage:'token',status:rt.status,data:JSON.parse(rt.text)};
  }

  const mcp=(p,tok,id,method,params)=>send(port,p,{
   method:'POST',
   headers:{Authorization:'Bearer '+tok,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
   body:JSON.stringify({jsonrpc:'2.0',id,method,params})
  });

  try{
   const readMeta=JSON.parse((await send(port,'/.well-known/oauth-protected-resource/vault/mcp')).text);
   const proposalMeta=JSON.parse((await send(port,'/.well-known/oauth-protected-resource/vault/propose/mcp')).text);
   assert.deepEqual(readMeta.scopes_supported,['mcp:read']);
   assert.deepEqual(proposalMeta.scopes_supported,['mcp:propose']);
   const chatProp=await authFlow({clientId:HOME_PROPOSERS.chatgpt.client,redirectUri:cloud.redirectUri,scope:'openid mcp:propose',resource:identity.proposeResource});
   const antiProp=await authFlow({clientId:HOME_PROPOSERS.antigravity.client,redirectUri:anti.redirectUri,scope:'openid mcp:propose',resource:identity.proposeResource});
   const chatRead=await authFlow({clientId:cloud.clientId,redirectUri:cloud.redirectUri,scope:'openid mcp:read',resource:identity.resource});
   for(const grant of [chatProp,antiProp,chatRead]) assert.equal(grant.status,200);
   assert.equal(chatProp.data.refresh_token,undefined);
   assert.equal((await mcp(readPath,chatProp.data.access_token,1,'tools/list',{})).status,401);
   assert.equal((await mcp(proposalPath,chatRead.data.access_token,2,'tools/list',{})).status,401);
   const propTools=JSON.parse((await mcp(proposalPath,chatProp.data.access_token,3,'tools/list',{})).text).result.tools.map(t=>t.name).sort();
   assert.deepEqual(propTools,['vault_get_proposal','vault_list_proposals','vault_propose_note', 'vault_submit_report']);
   const readTools=JSON.parse((await mcp(readPath,chatRead.data.access_token,4,'tools/list',{})).text).result.tools.map(t=>t.name).sort();
   assert.deepEqual(readTools,['vault_bootstrap_memory','vault_list_notes','vault_read_note','vault_search']);

   // Create long Unicode draft (> 16 KiB) + paginate losslessly
   const longUnicode='# Draft\n'+'é'.repeat(9000)+'🌱\nEND';
   const draftArgs={operation:'create',target_path:'01_Inbox/AI_Proposals/unicode-draft-01.md',base_commit_sha:commit,proposed_content:longUnicode,rationale:'Synthetic Unicode test',idempotency_key:'idem-unicode-01'};
   const created=JSON.parse((await mcp(proposalPath,chatProp.data.access_token,7,'tools/call',{name:'vault_propose_note',arguments:draftArgs})).text).result.structuredContent;
   assert.equal(created.status,'draft');assert.equal(created.author_agent,HOME_PROPOSERS.chatgpt.agent);

   let off=0,full='',pages=0;
   while(off!==null){
    const pg=JSON.parse((await mcp(proposalPath,chatProp.data.access_token,10+pages,'tools/call',{name:'vault_get_proposal',arguments:{proposal_id:created.proposal_id,offset:off}})).text).result.structuredContent.proposal;
    full+=pg.content;off=pg.next_offset;pages++;
   }
   assert.ok(pages>=2);assert.equal(full,longUnicode);

   // Author-only isolation: Antigravity proposer cannot list or read ChatGPT's draft
   const antiList=JSON.parse((await mcp(proposalPath,antiProp.data.access_token,20,'tools/call',{name:'vault_list_proposals',arguments:{}})).text).result.structuredContent;
   assert.equal(antiList.proposals.length,0);
   const antiGet=JSON.parse((await mcp(proposalPath,antiProp.data.access_token,21,'tools/call',{name:'vault_get_proposal',arguments:{proposal_id:created.proposal_id}})).text).result;
   assert.equal(antiGet.isError,true);assert.equal(JSON.parse(antiGet.content[0].text).status,404);

   // Idempotent replay + conflict on different fingerprint + collision + stale base + oversized + secret
   const replayed=JSON.parse((await mcp(proposalPath,chatProp.data.access_token,22,'tools/call',{name:'vault_propose_note',arguments:draftArgs})).text).result.structuredContent;
   assert.equal(replayed.proposal_id,created.proposal_id);
   const idemConflict=JSON.parse((await mcp(proposalPath,chatProp.data.access_token,23,'tools/call',{name:'vault_propose_note',arguments:{...draftArgs,rationale:'Changed'}})).text).result;
   assert.equal(idemConflict.isError,true);assert.equal(JSON.parse(idemConflict.content[0].text).status,409);
   const pathCollision=JSON.parse((await mcp(proposalPath,chatProp.data.access_token,24,'tools/call',{name:'vault_propose_note',arguments:{...draftArgs,target_path:'01_Inbox/AI_Proposals/existing-note.md',idempotency_key:'idem-coll-01'}})).text).result;
   assert.equal(pathCollision.isError,true);assert.equal(JSON.parse(pathCollision.content[0].text).status,409);
   const staleBase=JSON.parse((await mcp(proposalPath,chatProp.data.access_token,25,'tools/call',{name:'vault_propose_note',arguments:{...draftArgs,base_commit_sha:'d'.repeat(40),idempotency_key:'idem-stale-01'}})).text).result;
   assert.equal(staleBase.isError,true);assert.equal(JSON.parse(staleBase.content[0].text).status,409);
   const tooBig=JSON.parse((await mcp(proposalPath,chatProp.data.access_token,26,'tools/call',{name:'vault_propose_note',arguments:{...draftArgs,proposed_content:'a'.repeat(MAX_PROPOSAL_BYTES+1),idempotency_key:'idem-big-01'}})).text).result;
   assert.equal(tooBig.isError,true);assert.equal(JSON.parse(tooBig.content[0].text).status,400);
   const secReject=JSON.parse((await mcp(proposalPath,chatProp.data.access_token,27,'tools/call',{name:'vault_propose_note',arguments:{...draftArgs,proposed_content:'ghp_'+'A'.repeat(36),idempotency_key:'idem-sec-01'}})).text).result;
   assert.equal(secReject.isError,true);assert.equal(JSON.parse(secReject.content[0].text).status,422);

   // Multi-pool concurrency + restart persistence + ciphertext corruption
   const stubReader={commit,snapshot:async()=>({entries:new Map()})};
   const j1=new VaultProposalJournal({pool,reader:stubReader,encryptionKey:encKey});
   const j2=new VaultProposalJournal({pool:pool2,reader:stubReader,encryptionKey:encKey});
   const concArgs={operation:'create',target_path:'01_Inbox/AI_Proposals/concurrent-01.md',base_commit_sha:commit,proposed_content:'Concurrent body',rationale:'Concurrency',idempotency_key:'idem-conc-01'};
   const [cA,cB]=await Promise.all([j1.call({id:HOME_PROPOSERS.antigravity.agent,scopes:['propose']},'vault_propose_note',concArgs),j2.call({id:HOME_PROPOSERS.antigravity.agent,scopes:['propose']},'vault_propose_note',concArgs)]);
   assert.equal(cA.proposal_id,cB.proposal_id);

   // Retry succeeds even after base commit changes
   const jRestart=new VaultProposalJournal({pool:pool2,reader:{commit:'e'.repeat(40),snapshot:async()=>{throw Error('Should not snapshot on replay');}},encryptionKey:encKey});
   const retryAfterBase=await jRestart.call({id:HOME_PROPOSERS.antigravity.agent,scopes:['propose']},'vault_propose_note',concArgs);
   assert.equal(retryAfterBase.proposal_id,cA.proposal_id);

   // Ciphertext corruption fails closed with 503
   await pool.query('UPDATE aimh_vault_proposals SET ciphertext=UNHEX(REPEAT("00",40)) WHERE proposal_id=?',[cA.proposal_id]);
   await assert.rejects(jRestart.call({id:HOME_PROPOSERS.antigravity.agent,scopes:['propose']},'vault_get_proposal',{proposal_id:cA.proposal_id}),{status:503});

   assert.equal(git('rev-parse','HEAD'),commit);
   assert.equal(git('status','--porcelain'),'');

   // Independent revocation of ChatGPT proposer leaves Antigravity proposer and the reader intact
   const Adapter=createOidcAdapter({pool,encryptionKey:encKey,protectGrantRevocation:true});
   const access=await new Adapter('AccessToken').find(chatProp.data.access_token);
   assert.ok(access?.grantId);
   await Adapter.revokeFamilyByGrantRef(sha256(access.grantId));
   assert.equal((await mcp(proposalPath,chatProp.data.access_token,30,'tools/list',{})).status,401);
   assert.equal((await mcp(proposalPath,antiProp.data.access_token,31,'tools/list',{})).status,200);
   assert.equal((await mcp('/vault/mcp',chatRead.data.access_token,32,'tools/list',{})).status,200);
  }finally{
   app.server.closeAllConnections?.();
   await new Promise(r=>app.server.close(r));
  }
 }finally{
  await pool.end();
  await pool2.end();
 }
});
