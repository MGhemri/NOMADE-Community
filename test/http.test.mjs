import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { makeServer, parseAgents } from '../src/server.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex');
test('HTTP auth, REST, MCP initialize/list, origin and route restrictions',async()=>{
 const token=randomBytes(32).toString('base64url');
 const agents=parseAgents(JSON.stringify([{id:'reader',sha256:hash(token),scopes:['read']}]));
 const hosts=new Set();
 const server=makeServer({agents,hosts});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
 const address='127.0.0.1:'+server.address().port;hosts.add(address);
 const url='http://'+address;const headers={Authorization:'Bearer '+token,'Content-Type':'application/json',Accept:'application/json, text/event-stream'};
 const post=(path,data,h=headers)=>fetch(url+path,{method:'POST',headers:h,body:JSON.stringify(data)});
 assert.equal((await fetch(url+'/health')).status,200);
 assert.equal((await post('/api/tools/obsidian_list_notes',{}, {'Content-Type':'application/json'})).status,401);
 assert.equal((await post('/api/tools/obsidian_list_notes',{})).status,200);
 assert.equal((await post('/api/tools/obsidian_write_note',{})).status,403);
 assert.equal((await post('/api/tools/obsidian_list_notes?token=ignored',{})).status,400);
 assert.equal((await post('/api/tools/obsidian_list_notes',{}, {...headers,Origin:'https://untrusted.invalid'})).status,403);
 const init=await post('/mcp',{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'test',version:'1'}}});
 assert.equal(init.status,200);assert.equal((await init.json()).result.serverInfo.name,'ai-memory-hub-demo');
 const list=await post('/mcp',{jsonrpc:'2.0',id:2,method:'tools/list',params:{}},{...headers,'MCP-Protocol-Version':'2025-06-18'});
 assert.equal(list.status,200);const tools=(await list.json()).result.tools;assert.ok(tools.some(t=>t.name==='obsidian_read_note'));assert.ok(!tools.some(t=>t.name==='obsidian_write_note'));
 assert.equal((await fetch(url+'/mcp',{method:'GET',headers:{Authorization:'Bearer '+token}})).status,405);
 assert.equal((await fetch(url+'/api/tools/obsidian_list_notes',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'text/plain'},body:'{}'})).status,415);
 }finally{await new Promise(resolve=>server.close(resolve));}
});

test('MCP tools/call read, write, idempotent replay, conflict, scope and secret rejection',async()=>{
 const tokWriter=randomBytes(32).toString('base64url');
 const agents=parseAgents(JSON.stringify([{id:'writer',sha256:hash(tokWriter),scopes:['read','write']}]));
 const hosts=new Set();
 const server=makeServer({agents,hosts});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
 const address='127.0.0.1:'+server.address().port;hosts.add(address);
 const url='http://'+address+'/mcp';
 const headers={Authorization:'Bearer '+tokWriter,'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-06-18'};
 const callMcp=async(id,name,args)=>{const r=await fetch(url,{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}})});assert.equal(r.status,200);return (await r.json()).result;};
 const readRes=await callMcp(1,'obsidian_read_note',{path:'02_Projets/Demo.md'});
 assert.ok(!readRes.isError);
 const sha0=JSON.parse(readRes.content[0].text).sha256;
 const writeRes=await callMcp(2,'obsidian_append_note',{path:'02_Projets/Demo.md',content:'\nMCP ok',expected_sha256:sha0,idempotency_key:'mcp_test_01'});
 assert.ok(!writeRes.isError);
 const sha1=JSON.parse(writeRes.content[0].text).sha256;
 assert.notEqual(sha1,sha0);
 const replayRes=await callMcp(3,'obsidian_append_note',{path:'02_Projets/Demo.md',content:'\nMCP ok',expected_sha256:sha0,idempotency_key:'mcp_test_01'});
 assert.equal(JSON.parse(replayRes.content[0].text).sha256,sha1);
 const conflictRes=await callMcp(4,'obsidian_append_note',{path:'02_Projets/Demo.md',content:'\nStale',expected_sha256:sha0,idempotency_key:'mcp_test_02'});
 assert.equal(conflictRes.isError,true);assert.equal(JSON.parse(conflictRes.content[0].text).status,409);
 const scopeRes=await callMcp(5,'obsidian_record_handoff',{project:'Demo',summary:'No scope',idempotency_key:'mcp_test_03'});
 assert.equal(scopeRes.isError,true);assert.equal(JSON.parse(scopeRes.content[0].text).status,403);
 const secretRes=await callMcp(6,'obsidian_write_note',{path:'02_Projets/Demo.md',content:'npm_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',expected_sha256:sha1,idempotency_key:'mcp_test_04'});
 assert.equal(secretRes.isError,true);assert.equal(JSON.parse(secretRes.content[0].text).status,422);
 }finally{await new Promise(resolve=>server.close(resolve));}
});
