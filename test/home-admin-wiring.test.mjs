import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHash,randomBytes} from 'node:crypto';
import {buildHomeAdmin,homeAdminIdentity,validateAdminUiConfig} from '../src/home-admin-wiring.mjs';
import {homeConnectorIdentity} from '../src/home-connector-identity.mjs';
import {makeAdminApi} from '../src/admin-api.mjs';

const hash=s=>createHash('sha256').update(s).digest('hex');
const identity=homeConnectorIdentity('https://home.nomade-example.org');
const A='a'.repeat(40),B='b'.repeat(40),H='c'.repeat(64);
const mkReader=(commit,paths)=>{const notes=new Map(paths.map(p=>[p,{path:p,sha256:H,bytes:5}]));return {commit,notes,list:()=>({commit_sha:commit,notes:[...notes.values()]}),async read(path){if(!notes.has(path)){const e=new Error('x');e.status=404;throw e;}return {note:{path,content:'# '+path,sha256:H,commit_sha:commit,bytes:5,offset:0,next_offset:null}};}};};
const gen1={reader:mkReader(A,['a.md']),projectMap:{schema_version:1,approved_commit:A,projects:[{id:'alpha',name:'Alpha',status:'active',notes:['a.md']}]}};
const gen2={reader:mkReader(B,['a.md','b.md']),projectMap:{schema_version:1,approved_commit:B,projects:[{id:'alpha',name:'Alpha',status:'active',notes:['a.md','b.md']}]}};
let served=gen1;
const token=randomBytes(32).toString('base64url');
const pool={async query(sql,params){
 if(sql.includes('FROM aimh_admin_sessions'))return params[0]===hash(token)?[{session_hash:params[0],expires_at:9e12}]:[];
 if(sql.startsWith('SELECT COUNT'))return [{n:2}];
 if(sql.includes('aimh_vault_proposals'))throw new Error('proposal journal must not be read for writing on Home');
 return [];
},async getConnection(){throw new Error('unused');}};
let accept=()=>true;
const adminTokenHash=hash(randomBytes(32).toString('base64url'));
const updateRequests=[];
const admin=buildHomeAdmin({pool,identity,acceptRequest:req=>accept(req),secondFactor:async()=>false,adminTokenHash,
 updates:{status:async force=>({checked:true,force:!!force}),install:async ({tag})=>{updateRequests.push(tag);return {accepted:true};}},
 source:{reader:()=>served.reader,projectMap:()=>served.projectMap,generation:()=>({commit:served.reader.commit})},
 clients:[{clientId:'nomade-home-chatgpt',agentId:'home-preview-chatgpt-reader',scopes:['mcp:read'],redirectUri:'https://chatgpt.com/connector/oauth/abc'}]});
const server=http.createServer((req,res)=>admin.handle(req,res));
await new Promise(r=>server.listen(0,'127.0.0.1',r));
test.after(()=>server.close());
const csrf=t=>hash('aimh-local-logout:'+t);
const call=(method,path,{session=true,body,headers={}}={})=>new Promise((resolve,reject)=>{
 const data=body===undefined?null:JSON.stringify(body);
 const req=http.request({host:'127.0.0.1',port:server.address().port,path,method,headers:{host:identity.host,...(session?{cookie:'__Host-aimh_admin='+token}:{}),...(data?{'content-type':'application/json','content-length':Buffer.byteLength(data)}:{}),...headers}},res=>{const c=[];res.on('data',x=>c.push(x));res.on('end',()=>{const text=Buffer.concat(c).toString();let json=null;try{json=JSON.parse(text)}catch{}resolve({status:res.statusCode,headers:res.headers,text,json});});});
 req.on('error',reject);if(data)req.write(data);req.end();
});
const post=(path,body)=>call('POST',path,{body,headers:{origin:identity.origin,'x-aimh-csrf':csrf(token)}});

test('admin UI configuration is exact, separate from the OAuth owner credential and needs a documentary profile',()=>{
 const owner=hash('owner'),ok={enabled:true,adminTokenHash:hash('admin'),privatePort:8443};
 assert.equal(validateAdminUiConfig(undefined,{ownerCredentialHash:owner,hasDocumentary:true}),null);
 assert.equal(validateAdminUiConfig(ok,{ownerCredentialHash:owner,hasDocumentary:true}).adminTokenHash,ok.adminTokenHash);
 for(const bad of [null,[],{},{enabled:false,adminTokenHash:ok.adminTokenHash,privatePort:8443},{enabled:true},{enabled:true,adminTokenHash:'x',privatePort:8443},{...ok,extra:1},{enabled:true,adminTokenHash:owner,privatePort:8443},
  {enabled:true,adminTokenHash:ok.adminTokenHash},{...ok,privatePort:443},{...ok,privatePort:18445},{...ok,privatePort:80},{...ok,privatePort:70000},{...ok,privatePort:'8443'}])
  assert.throws(()=>validateAdminUiConfig(bad,{ownerCredentialHash:owner,hasDocumentary:true}),/Home admin/);
 assert.throws(()=>validateAdminUiConfig(ok,{ownerCredentialHash:owner,hasDocumentary:false}),/documentary/);
 assert.equal(validateAdminUiConfig(ok,{ownerCredentialHash:owner,hasDocumentary:true}).privatePort,8443);
 const id=homeAdminIdentity({rpID:'nomade.example.invalid'},8443);
 assert.deepEqual({...id},{rpID:'nomade.example.invalid',port:8443,host:'nomade.example.invalid:8443',origin:'https://nomade.example.invalid:8443'});
});
test('routing: only exact admin paths are claimed; MCP, OAuth and introspection are never claimed',()=>{
 for(const p of ['/admin','/admin/api/tree','/admin/ui/app.js','/admin/login'])assert.equal(admin.handles(p),true,p);
 for(const p of ['/vault/mcp','/token','/token/introspection','/auth','/admin/api/../mcp','/admin/api/secrets','/admin/ui/../../x','/admin/passkeys/revoke','//admin'])assert.equal(admin.handles(p),false,p);
});
test('installing from Settings requires the owner session, same origin, and CSRF',async()=>{
 const path='/admin/api/install-update',body={tag:'v1.0.1'};
 assert.equal((await call('GET','/admin/api/updates',{session:false})).status,401);
 assert.deepEqual((await call('GET','/admin/api/updates')).json,{checked:true,force:false});
 assert.deepEqual((await post('/admin/api/check-updates',{})).json,{checked:true,force:true});
 assert.equal((await call('POST',path,{body,session:false,headers:{origin:identity.origin}})).status,401);
 assert.equal((await call('POST',path,{body,headers:{origin:identity.origin}})).status,403);
 assert.equal((await call('POST',path,{body,headers:{origin:'https://foreign.invalid','x-aimh-csrf':csrf(token)}})).status,403);
 assert.equal((await call('GET',path)).status,404);
 assert.deepEqual(updateRequests,[]);
 assert.equal((await post(path,body)).status,202);
 assert.deepEqual(updateRequests,['v1.0.1']);
});
test('the Home listener accepts only the two language preferences and preserves API guards',async()=>{
 const selected=await call('GET','/admin?lang=fr',{headers:{'sec-fetch-site':'same-origin'}});
 assert.equal(selected.status,303);
 assert.match(selected.headers['set-cookie'][0],/^nomade_ui_language=fr;/);
 for(const path of ['/admin?lang=es','/admin?lang=fr&x=1','/admin/api/overview?lang=fr']){
  assert.equal((await call('GET',path)).status,400);
 }
 const external={'sec-fetch-site':'cross-site','sec-fetch-mode':'navigate','sec-fetch-dest':'document','sec-fetch-user':'?1'};
 const fromLink=await call('GET','/admin?lang=fr',{session:false,headers:external});
 assert.equal(fromLink.status,200);
 assert.match(fromLink.text,/<html lang="fr".*Continuer vers NOMADE/s);
 assert.equal((await call('GET','/admin?lang=fr',{headers:{'sec-fetch-site':'cross-site'}})).status,403);
 assert.equal((await call('GET','/admin/api/overview',{headers:external})).status,403);
});
test('Home counts configured profiles with stored grants and preserves unknown values',async()=>{
 const clients=[{clientId:'one'},{clientId:'two'}];
 const options={pool,environment:'home',clients};
 const counts=(await makeAdminApi({...options,grantStatus:async ids=>new Map(ids.map((id,i)=>[id,i?0:2]))}).overview()).counts;
 assert.equal(counts.clientsWithGrants,1);
 assert.equal(counts.pendingCas,null);
 const unavailable=await makeAdminApi({...options,grantStatus:async()=>{throw Error('fixture');}}).overview();
 assert.equal(unavailable.counts.clientsWithGrants,null);
});
test('the API follows the generation currently served, without restart',async()=>{
 served=gen1;
 let o=await call('GET','/admin/api/overview');
 assert.equal(o.json.vault.commit_sha,A);assert.equal(o.json.vault.notes,1);assert.equal(o.json.environment,'home');
 assert.deepEqual((await call('GET','/admin/api/tree')).json.notes.map(n=>n.path),['a.md']);
 served=gen2; // automatic publication / refresh swaps the served generation
 o=await call('GET','/admin/api/overview');
 assert.equal(o.json.vault.commit_sha,B);assert.equal(o.json.vault.notes,2);assert.equal(o.json.vault.generation.commit,B);
 assert.deepEqual((await call('GET','/admin/api/tree')).json.notes.map(n=>n.path),['a.md','b.md']);
 assert.equal((await call('GET','/admin/api/projects')).json.projects[0].notes.length,2);
 assert.equal((await post('/admin/api/note',{path:'b.md'})).json.note.commit_sha,B);
 served=gen1;
 assert.equal((await post('/admin/api/note',{path:'b.md'})).status,404,'a note of a retired generation is no longer readable');
});
test('Home has no deposit path from the UI: no grant is invented and the journal is never written',async()=>{
 served=gen1;
 const o=(await call('GET','/admin/api/overview')).json;
 assert.equal(o.proposals.writable,false);assert.equal(o.proposals.reason,'home_requires_agent_grant');
 const p=await call('GET','/admin/api/proposals');assert.equal(p.json.available,false);assert.equal(p.json.reason,'home_requires_agent_grant');
 const body={slug:'maj-alpha-20261130',content:'# x',rationale:'r',base_commit_sha:A,idempotency_key:'ui-12345678'};
 assert.equal((await post('/admin/api/propose',body)).status,404);
 assert.equal((await call('POST','/admin/api/propose',{body,headers:{origin:identity.origin}})).status,403);
});
test('Home identity: ingress guard, session, CSRF and strict CSP apply; the shell names the real Home',async()=>{
 assert.equal((await call('GET','/admin/api/overview',{session:false})).status,401);
 assert.equal((await call('POST','/admin/api/note',{body:{path:'a.md'},headers:{origin:identity.origin}})).status,403);
 assert.equal((await call('POST','/admin/api/note',{body:{path:'a.md'},headers:{origin:'https://foreign-origin.invalid','x-aimh-csrf':csrf(token)}})).status,403,'the preproduction origin is not accepted on Home');
 assert.equal((await post('/admin/api/note',{path:'../x'})).status,404);
 const shell=await call('GET','/admin');
 assert.equal(shell.status,200);assert.match(shell.text,/<html lang="en"/);assert.doesNotMatch(shell.text,/id="env"/);
 assert.doesNotMatch(shell.headers['content-security-policy'],/unsafe-inline|https?:/);
 accept=()=>false;
 try{assert.equal((await call('GET','/admin/api/overview')).status,403);}finally{accept=()=>true;}
 assert.equal((await call('GET','/admin/api/overview?x=1')).status,400);
});
test('agents list shows the Home reader clients without callback paths or secrets',async()=>{
 const a=(await call('GET','/admin/api/agents')).json;
 assert.equal(a.agents[0].label,'ChatGPT');assert.equal(a.agents[0].role,'Lecture de NOMADE Home');
 assert.doesNotMatch(JSON.stringify(a),/connector\/oauth|secret|token/i);
});

test('grant revocation route is owner-only, POST-only, and disabled without grant wiring',async()=>{
 const path='/admin/api/revoke-agent',body={client_id:'nomade-home-chatgpt'};
 assert.equal(admin.handles(path),true);
 assert.equal((await call('POST',path,{session:false,body,headers:{origin:identity.origin}})).status,401);
 assert.equal((await call('POST',path,{body,headers:{origin:identity.origin}})).status,403);
 assert.equal((await call('POST',path,{body,headers:{origin:'https://foreign.invalid','x-aimh-csrf':csrf(token)}})).status,403);
 assert.equal((await call('GET',path)).status,404);
 assert.equal((await post(path,body)).status,404);
});
