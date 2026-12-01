import test from 'node:test';
import assert from 'node:assert/strict';
import {parseRefreshClients,policyRefreshTtl,MAX_CHAIN_SECONDS} from '../src/refresh-policy.mjs';
const clients=new Map([
 ['reader',{clientId:'reader',redirectUri:'https://claude.ai/api/mcp/auth_callback',scopes:['mcp:read']}],
 ['handoff',{clientId:'handoff',redirectUri:'https://chatgpt.com/connector_platform_oauth_redirect',scopes:['mcp:read','mcp:handoff']}],
 ['proposer',{clientId:'proposer',redirectUri:'https://claude.ai/x',scopes:['mcp:propose']}]
]);
test('refresh policy is explicit, bounded and read-only',()=>{
 assert.equal(parseRefreshClients(undefined,clients).size,0);
 const p=parseRefreshClients({reader:{chainSeconds:30*86400,idleSeconds:7*86400,requireOfflineAccess:true}},clients).get('reader');
 assert.deepEqual(p,{chainSeconds:30*86400,idleSeconds:7*86400,requireOfflineAccess:true});
 assert.equal(parseRefreshClients({reader:{chainSeconds:86400,idleSeconds:86400}},clients).get('reader').requireOfflineAccess,true);
 for(const bad of [null,[],{handoff:{chainSeconds:86400,idleSeconds:86400}},{proposer:{chainSeconds:86400,idleSeconds:86400}},{missing:{chainSeconds:86400,idleSeconds:86400}},
  {reader:{chainSeconds:MAX_CHAIN_SECONDS+1,idleSeconds:86400}},{reader:{chainSeconds:86400,idleSeconds:86401}},{reader:{chainSeconds:3599,idleSeconds:3599}},
  {reader:{chainSeconds:'86400',idleSeconds:86400}},{reader:{chainSeconds:86400,idleSeconds:86400,requireOfflineAccess:false}},{reader:{chainSeconds:86400,idleSeconds:86400,requireOfflineAccess:'no'}},{reader:{chainSeconds:86400,idleSeconds:86400,write:true}}])
  assert.throws(()=>parseRefreshClients(bad,clients),JSON.stringify(bad));
});
test('refresh TTL never exceeds inactivity or remaining chain',()=>{
 const p={chainSeconds:30*86400,idleSeconds:7*86400};
 const now=2_000_000_000;
 assert.equal(policyRefreshTtl(p,{iiat:now},now),7*86400);
 assert.equal(policyRefreshTtl(p,{iiat:now-29*86400},now),86400);
 assert.equal(policyRefreshTtl(p,{iiat:now-31*86400},now),1);
 assert.throws(()=>policyRefreshTtl(p,{iiat:now+10},now));
 assert.throws(()=>policyRefreshTtl(undefined,{iiat:now},now));
});
