import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHash,randomBytes} from 'node:crypto';
import {makeLocalAdminConsole} from '../src/local-admin-console.mjs';
import {makeAdminApi} from '../src/admin-api.mjs';
import {loadUiAssets} from '../src/admin-ui.mjs';

const hash=s=>createHash('sha256').update(s).digest('hex');
const C='a'.repeat(40),H='b'.repeat(64);
const notes=new Map([['10_Projets/alpha.md',{path:'10_Projets/alpha.md',sha256:H,bytes:7}]]);
const reader={commit:C,notes,list:()=>({commit_sha:C,notes:[...notes.values()]}),async read(path){if(!notes.has(path)){const e=new Error('x');e.status=404;throw e;}return {note:{path,content:'# Alpha',sha256:H,commit_sha:C,bytes:7,offset:0,next_offset:null}};}};
const token=randomBytes(32).toString('base64url');
const proposalCalls=[];
const proposals={async call(actor,name,args){proposalCalls.push({actor,name,args});return {proposal_id:'p1',target_path:args.target_path,base_commit_sha:args.base_commit_sha,proposed_sha256:H,created_at:new Date()};}};
const pool={async query(sql,params){
 if(sql.includes('FROM aimh_admin_sessions'))return params[0]===hash(token)?[{session_hash:params[0],expires_at:9e12}]:[];
 if(sql.startsWith('SELECT COUNT'))return [{n:1}];
 return [];
},async getConnection(){throw new Error('unused');}};
const api=makeAdminApi({pool,reader,projectMap:{schema_version:1,approved_commit:C,projects:[{id:'alpha',name:'Alpha',notes:['10_Projets/alpha.md']}]},proposals,clients:[{clientId:'obs-hub-claude-code',agentId:'claude-code-agent',redirectUri:'http://localhost:18960/callback',scopes:['mcp:read']}]});
const PORT=18871,origin='http://127.0.0.1:'+PORT;
const admin=makeLocalAdminConsole({pool,adminTokenHash:hash(randomBytes(32).toString('base64url')),port:PORT,clock:()=>1_750_000_000_000,ui:{api,assets:loadUiAssets()}});
const plain=makeLocalAdminConsole({pool,adminTokenHash:hash('x'.repeat(43)),port:PORT+1,clock:()=>1_750_000_000_000});
await admin.listen();await plain.listen();
test.after(()=>{admin.server.close();plain.server.close();});

const csrf=t=>hash('aimh-local-logout:'+t);
function call(method,path,{session=true,body,headers={},port=PORT}={}){
 return new Promise((resolve,reject)=>{
  const data=body===undefined?null:JSON.stringify(body);
  const req=http.request({host:'127.0.0.1',port,path,method,headers:{host:'127.0.0.1:'+port,...(session?{cookie:'aimh_local_admin='+token}:{}),...(data?{'content-type':'application/json','content-length':Buffer.byteLength(data)}:{}),...headers}},res=>{
   const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>{const text=Buffer.concat(chunks).toString('utf8');let json=null;try{json=JSON.parse(text)}catch{}resolve({status:res.statusCode,headers:res.headers,text,json});});
  });
  req.on('error',reject);if(data)req.write(data);req.end();
 });
}
const post=(path,body,extra={})=>call('POST',path,{body,headers:{origin,'x-aimh-csrf':csrf(token),...extra}});

test('every API route refuses a request without a valid owner session',async()=>{
 for(const p of ['overview','projects','tree','agents','activity','system','proposals','passkeys'])assert.equal((await call('GET','/admin/api/'+p,{session:false})).status,401,p);
 for(const p of ['note','propose'])assert.equal((await call('POST','/admin/api/'+p,{session:false,body:{},headers:{origin}})).status,401,p);
 const bad=await call('GET','/admin/api/overview',{headers:{cookie:'aimh_local_admin='+randomBytes(32).toString('base64url')},session:false});
 assert.equal(bad.status,401);assert.doesNotMatch(bad.text,/counts|vault/);
});
test('owner session reads real data; responses are no-store JSON without secrets',async()=>{
 const o=await call('GET','/admin/api/overview');
 assert.equal(o.status,200);assert.match(o.headers['content-type'],/application\/json/);assert.equal(o.headers['cache-control'],'no-store');
 assert.equal(o.json.vault.notes,1);assert.equal(o.json.environment,'local-test');
 const a=await call('GET','/admin/api/agents');assert.equal(a.json.agents[0].label,'Claude Code');
 for(const p of ['overview','projects','tree','agents','activity','proposals'])assert.doesNotMatch((await call('GET','/admin/api/'+p)).text,/ciphertext|fingerprint|idempotency|access_token|refresh_token|secret|encryption/i,p);
});
test('note reads are POST + CSRF + same origin; unapproved and traversal paths are refused',async()=>{
 assert.equal((await call('POST','/admin/api/note',{body:{path:'10_Projets/alpha.md'},headers:{origin}})).status,403);
 assert.equal((await call('POST','/admin/api/note',{body:{path:'10_Projets/alpha.md'},headers:{origin:'http://evil.example','x-aimh-csrf':csrf(token)}})).status,403);
 assert.equal((await post('/admin/api/note',{path:'10_Projets/alpha.md'},{'x-aimh-csrf':'0'.repeat(64)})).status,403);
 assert.equal((await post('/admin/api/note',{path:'10_Projets/alpha.md'})).json.note.content,'# Alpha');
 for(const path of ['../../etc/passwd','10_Projets/zzz.md'])assert.equal((await post('/admin/api/note',{path})).status,404);
 assert.equal((await post('/admin/api/note',{nope:1})).status,400);
 assert.equal((await call('POST','/admin/api/note',{body:'[]',headers:{origin,'x-aimh-csrf':csrf(token)}})).status,400);
});
test('proposal writes require CSRF and reach the journal as the owner proposer only',async()=>{
 const body={slug:'maj-alpha-20261130',content:'# x',rationale:'raison',base_commit_sha:C,idempotency_key:'ui-12345678'};
 assert.equal((await call('POST','/admin/api/propose',{body,headers:{origin}})).status,403);
 assert.equal(proposalCalls.length,0);
 const r=await post('/admin/api/propose',body);
 assert.equal(r.status,200);assert.equal(proposalCalls.length,1);assert.equal(proposalCalls[0].actor.id,'owner-ui-proposer');assert.equal(proposalCalls[0].args.operation,'create');
 assert.equal((await post('/admin/api/propose',{...body,target_path:'../x'})).status,400);
 assert.equal((await post('/admin/api/propose',{...body,slug:'../../x'})).status,400);
 assert.equal(proposalCalls.length,1);
});
test('there is no write verb: PUT, DELETE and PATCH on API routes are refused',async()=>{
 for(const m of ['PUT','DELETE','PATCH'])assert.equal((await call(m,'/admin/api/overview',{headers:{origin,'x-aimh-csrf':csrf(token)}})).status,405,m);
 assert.equal((await call('GET','/admin/api/note')).status,404);
 assert.equal((await call('GET','/admin/api/secrets')).status,404);
});
test('shell and assets: strict CSP (no unsafe-inline, no foreign origin), CSRF embedded, assets cacheable by ETag',async()=>{
 const shell=await call('GET','/admin');
 assert.equal(shell.status,200);assert.match(shell.text,/<meta name="csrf" content="[a-f0-9]{64}">/);
 const csp=shell.headers['content-security-policy'];
 assert.match(csp,/default-src 'none'/);assert.doesNotMatch(csp,/unsafe-inline|unsafe-eval|https?:\/\/|\*/);assert.match(csp,/frame-ancestors 'none'/);
 assert.doesNotMatch(shell.text,/<script(?![^>]*src=)[^>]*>(?!\s*<\/)/,'no inline script without src when passkeys are off');
 assert.doesNotMatch(shell.text,/https?:\/\/(?!127\.0\.0\.1)/);
 const css=await call('GET','/admin/ui/app.css',{session:false});
 assert.equal(css.status,200);assert.match(css.headers['content-type'],/text\/css/);
 assert.doesNotMatch(css.text,/@import|url\(\s*['"]?https?:/);
 assert.equal((await call('GET','/admin/ui/app.css',{session:false,headers:{'if-none-match':css.headers.etag}})).status,304);
 const js=await call('GET','/admin/ui/app.js',{session:false});assert.match(js.headers['content-type'],/javascript/);
 assert.doesNotMatch(js.text.replace('https://agent-plugins.org/schemas/1.0.0/',''),/https?:\/\/(?!localhost)/,'UI code makes no external request');
 assert.doesNotMatch(js.text,/\sstyle="/,'strict CSP forbids inline style attributes');
 assert.doesNotMatch(shell.text,/\sstyle="/);
 assert.doesNotMatch(js.text,/innerHTML\s*=\s*[^;]*\b(location|document\.cookie)\b/);
 assert.equal((await call('GET','/admin/ui/../../package.json',{session:false})).status,404);
 assert.equal((await call('GET','/admin/ui/app.js?x=1',{session:false})).status,404);
 assert.equal((await call('GET','/admin/ui/assets/nomade-wordmark.png',{session:false})).status,200);
 assert.equal((await call('GET','/admin/ui/assets/nomade-access-logo.png',{session:false})).status,200);
});
test('login page uses the shared shell and keeps the original form fields',async()=>{
 const l=await call('GET','/admin',{session:false});
 assert.match(l.text,/name="credential"/);assert.match(l.text,/action="\/admin\/login"/);assert.match(l.text,/class="access-logo"/);assert.match(l.text,/nomade-access-logo\.png/);assert.doesNotMatch(l.text,/nomade-wordmark/);
 const refused=await call('GET','/admin/unknown',{session:false});
 assert.equal(refused.status,404);assert.match(refused.text,/Not found/);assert.match(refused.text,/REF-NOTFOUND/);assert.match(refused.text,/href="\/admin"/);
});

test('English is the default and the French preference is shared with the owner console',async()=>{
 const initial=await call('GET','/admin',{session:false,headers:{'accept-language':'fr-FR'}});
 assert.match(initial.text,/<html lang="en".*Welcome to NOMADE/s);
 const change=await call('GET','/admin?lang=fr',{session:false});
 assert.equal(change.status,303);
 assert.equal(change.headers.location,'/admin');
 const cookie=change.headers['set-cookie'][0].split(';',1)[0];
 const french=await call('GET','/admin',{session:false,headers:{cookie}});
 assert.match(french.text,/<html lang="fr".*Bienvenue sur NOMADE/s);
 const shell=await call('GET','/admin',{headers:{cookie:'aimh_local_admin='+token+'; '+cookie}});
 assert.match(shell.text,/<html lang="fr".*Afficher le bureau/s);
});
test('without the explicit UI switch none of the new routes exist',async()=>{
 for(const p of ['/admin/api/overview','/admin/ui/app.js'])assert.equal((await call('GET',p,{port:PORT+1})).status,404,p);
 const legacy=await call('GET','/admin',{session:false,port:PORT+1});assert.match(legacy.text,/Console propriétaire/);
});
test('invalid UI configuration is rejected at construction',()=>{
 assert.throws(()=>makeLocalAdminConsole({pool,adminTokenHash:hash('y'),port:18890,ui:{api:{},assets:new Map()}}),/Invalid UI configuration/);
});

test('system supervision: owner session only, read-only, no-store, no secret or path',async()=>{
 const r=await call('GET','/admin/api/system');
 assert.equal(r.status,200);assert.equal(r.headers['cache-control'],'no-store');assert.equal(r.json.available,true);
 assert.doesNotMatch(r.text,/secret|token|password|PATH=|HOME=|\/proc|\/sys|\/etc/i);
 const bad=await call('GET','/admin/api/system',{headers:{cookie:'aimh_local_admin='+randomBytes(32).toString('base64url')},session:false});
 assert.equal(bad.status,401);assert.doesNotMatch(bad.text,/cpu|memory/);
 for(const m of ['POST','PUT','DELETE'])assert.notEqual((await call(m,'/admin/api/system',{body:{},headers:{origin,'x-aimh-csrf':csrf(token)}})).status,200,m);
 assert.equal((await call('GET','/admin/api/system?x=1',{session:true})).status,404);
 assert.equal((await call('GET','/admin/api/system',{port:PORT+1})).status,404); // console without UI exposes nothing
});

test('no inline style attribute in server-rendered console pages (the CSP forbids them)',async()=>{
 const {readFileSync}=await import('node:fs');
 for(const f of ['src/local-admin-console.mjs','src/admin-ui.mjs'])assert.doesNotMatch(readFileSync(new URL('../'+f,import.meta.url),'utf8'),/style="/,f);
});
