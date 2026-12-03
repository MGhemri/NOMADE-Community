import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext,Script} from 'node:vm';
import {crc32} from 'node:zlib';

const source=readFileSync(new URL('../ui/app.js',import.meta.url),'utf8');
const start=source.indexOf('/* Connection center');
const end=source.indexOf('V.activity=',start);
function view(response){
 const V={};
 const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 runInNewContext(source.slice(start,end),{V,esc,uiText:(_en,fr)=>fr,displayLabel:v=>v,api:async()=>response,head:t=>'<h1>'+t+'</h1>',ic:()=>'',NA:(t,m)=>t+m,$$:()=>[]});
 return async()=>{const el={innerHTML:''};await V.agents(el);return el.innerHTML;};
}
const callback='https://chatgpt.com/connector_platform_oauth_redirect';
const profile=(id,extra={})=>({client_id:id,label:'Test',role:'Reader',mcp_url:'https://example.invalid/vault/mcp',scopes:[{scope:'mcp:read',label:'Lecture'}],...extra});

test('connection center remains in the Agents route and parses as JavaScript',()=>{
 assert.ok(start>=0&&end>start);
 assert.match(source,/\["agents",uiText\("Connect assistants","Connecter mes IA"\),"agent"\]/);
 assert.doesNotThrow(()=>new Script(source));
});
test('three assistants are visible even with no configured clients',async()=>{
 const html=await view({available:true,mcp_url:'https://example.invalid/vault/mcp',agents:[]})();
 for(const name of ['ChatGPT','Claude','Antigravity'])assert.match(html,new RegExp(name));
 assert.equal((html.match(/Non configuré/g)||[]).length,3);
 assert.equal((html.match(/Connexion non vérifiée/g)||[]).length,3);
 assert.doesNotMatch(html,/data-copy="undefined"|data-chatgpt-config=/);
});
test('configured profiles show actual scopes, endpoints and separate revocation actions',async()=>{
 const html=await view({available:true,revocation_available:true,agents:[profile('nomade-home-claude'),profile('nomade-home-claude-proposer',{mcp_url:'https://example.invalid/vault/propose/mcp',scopes:[{scope:'mcp:propose',label:'Dépôt'}]})]})();
 assert.match(html,/vault\/propose\/mcp/);
 assert.match(html,/Dépôt/);
 assert.match(html,/data-revoke="nomade-home-claude-proposer"/);
 assert.match(html,/Connexion non vérifiée/);
 assert.match(html,/vault_bootstrap_memory/);
});
test('untrusted strings are escaped and unavailable revocation is not offered',async()=>{
 const html=await view({available:true,agents:[profile('bad;echo x',{label:'<img src=x onerror=alert(1)>'})]})();
 assert.match(html,/&lt;img/);
 assert.doesNotMatch(html,/<img src=x/);
 assert.doesNotMatch(html,/data-revoke=/);
});
test('unavailable API is not displayed as disconnected',async()=>{
 const html=await view({available:false})();
 assert.match(html,/profils ne sont pas disponibles/);
 assert.doesNotMatch(html,/Non configuré/);
});
test('ChatGPT setup exports the configured unified profile without credentials',async()=>{
 const reader=profile('nomade-home-chatgpt');
 const scopes=['mcp:read','mcp:propose','openid','offline_access'];
 const unified=profile('nomade-home-chatgpt-memory',{callback_url:callback,scopes:scopes.map(scope=>({scope})),credential:'private-fixture'});
 const html=await view({available:true,agents:[reader,unified]})();
 assert.equal([...html.matchAll(/data-chatgpt-config=/g)].length,1);
 assert.match(html,/Télécharger le plugin pour ChatGPT/);
 const encoded=html.match(/data-chatgpt-config="([^"]+)"/)[1];
 const config=JSON.parse(encoded.replaceAll('&quot;','"'));
 assert.equal(config.serverUrl,unified.mcp_url);
 assert.equal(config.oauth.clientId,unified.client_id);
 assert.deepEqual(config.oauth.scopes,scopes);
 assert.ok(html.includes('data-copy="'+scopes.join(' ')+'"'));
 assert.ok(html.includes('data-copy="'+callback+'"'));
 assert.ok(!encoded.includes('chatgpt.com'));
 assert.doesNotMatch(encoded,/private-fixture/);
});
test('ChatGPT offers the reader only when its own endpoint and callback are configured',async()=>{
 const reader=profile('nomade-home-chatgpt',{callback_url:callback});
 const settings={available:true,mcp_url:reader.mcp_url};
 const html=await view({...settings,agents:[reader]})();
 assert.match(html,/data-chatgpt-config=/);
 assert.match(html,/data-copy="mcp:read"/);
 assert.doesNotMatch(html,/mcp:propose|offline_access/);
 const incomplete=await view({...settings,agents:[{...reader,callback_url:null}]})();
 assert.doesNotMatch(incomplete,/data-chatgpt-config=/);
});
test('ChatGPT ZIP contains a portable manifest and the configured OAuth transport',async()=>{
 const start=source.indexOf('function chatgptArchive(');
 const end=source.indexOf('function chatgptSetup(',start);
 const archive=runInNewContext(source.slice(start,end)+';chatgptArchive',{URL,TextEncoder,Blob});
 const config={name:'Nomade ChatGPT',description:'Mémoire NOMADE',serverUrl:'https://demo.example/vault/mcp',
  oauth:{clientId:'nomade-home-chatgpt-memory',scopes:['mcp:read','mcp:propose','openid','offline_access'],accessToken:'private-fixture'}};
 const icon=readFileSync(new URL('../ui/assets/nomade-chatgpt.png',import.meta.url));
 const read=(name)=>readFileSync(new URL('../plugins/chatgpt/'+name,import.meta.url));
 const manifest=JSON.parse(read('plugin.json'));
 const skill=read('skills/nomade-memory/SKILL.md');
 const assets=()=>({manifest,skill,icon,mcp:JSON.parse(read('connector.template.json'))});
 const zip=Buffer.from(await archive(config,assets()).arrayBuffer());
 const entries={};
 let offset=0;
 while(zip.readUInt32LE(offset)===0x04034b50){
  const nameLength=zip.readUInt16LE(offset+26),size=zip.readUInt32LE(offset+18);
  const name=zip.subarray(offset+30,offset+30+nameLength).toString();
  const data=zip.subarray(offset+30+nameLength,offset+30+nameLength+size);
  assert.equal(crc32(data),zip.readUInt32LE(offset+14));
  entries[name]=name.endsWith('.json')?JSON.parse(data):data;
  offset+=30+nameLength+size;
 }
 assert.equal(zip.readUInt32LE(offset),0x02014b50);
 assert.equal(zip.readUInt32LE(zip.length-22),0x06054b50);
 assert.equal(zip.readUInt32LE(zip.length-6),offset);
 assert.deepEqual(Object.keys(entries),['plugin.json','mcp.json','assets/nomade-chatgpt.png','skills/nomade-memory/SKILL.md']);
 assert.deepEqual(entries['assets/nomade-chatgpt.png'],icon);
 assert.equal(entries['plugin.json'].extensions['com.openai'].interface.composerIcon,'./assets/nomade-chatgpt.png');
 assert.deepEqual(entries['plugin.json'],manifest);
 assert.deepEqual(entries['skills/nomade-memory/SKILL.md'],skill);
 const server=entries['mcp.json'].mcpServers.nomade;
 assert.equal(server.url,config.serverUrl);
 assert.deepEqual(server.extensions['com.openai'].auth,{
  type:'oauth',client:{mode:'provided',clientId:config.oauth.clientId,tokenEndpointAuthMethod:'none'},
  defaultScopes:['mcp:read','mcp:propose'],baseScopes:['openid','offline_access']
 });
 assert.doesNotMatch(zip.toString(),/private-fixture/);
 assert.throws(()=>archive({...config,serverUrl:config.serverUrl+'?token=private'},assets()),/Invalid NOMADE MCP URL/);
});
