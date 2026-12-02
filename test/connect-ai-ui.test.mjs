import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext,Script} from 'node:vm';

const source=readFileSync(new URL('../ui/app.js',import.meta.url),'utf8');
const start=source.indexOf('/* Connection center');
const end=source.indexOf('V.activity=',start);
function view(response){
 const V={};
 const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 runInNewContext(source.slice(start,end),{V,esc,uiText:(_en,fr)=>fr,displayLabel:v=>v,api:async()=>response,head:t=>'<h1>'+t+'</h1>',ic:()=>'',NA:(t,m)=>t+m,$$:()=>[]});
 return async()=>{const el={innerHTML:''};await V.agents(el);return el.innerHTML;};
}
const profile=(id,extra={})=>({client_id:id,label:'Test',role:'Reader',mcp_url:'https://example.invalid/vault/mcp',scopes:[{scope:'mcp:read',label:'Lecture'}],...extra});

test('connection center remains in the Agents route and parses as JavaScript',()=>{
 assert.ok(start>=0&&end>start);
 assert.match(source,/\["agents",uiText\("Connect assistants","Connecter mes IA"\),"agent"\]/);
 assert.doesNotThrow(()=>new Script(source));
});
test('three assistants are visible even with no configured clients',async()=>{
 const html=await view({available:true,agents:[]})();
 for(const name of ['ChatGPT','Claude','Antigravity'])assert.match(html,new RegExp(name));
 assert.equal((html.match(/Non configuré/g)||[]).length,3);
 assert.equal((html.match(/Connexion non vérifiée/g)||[]).length,3);
 assert.doesNotMatch(html,/data-copy="undefined"/);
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
