import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {makeOidcCodec} from '../src/oidc-adapter.mjs';
import {makeAdminGrantStatus} from '../src/admin-grant-status.mjs';
import {makeAdminApi} from '../src/admin-api.mjs';

const key=randomBytes(32),codec=makeOidcCodec(key);
const row=(id,clientId)=>({id_hash:id,ciphertext:codec.encrypt('Grant',id,{clientId,accountId:'test-owner'})});
test('aggregates only unexpired non-revoked grants, returns counts for configured clients only',async()=>{
 const pool={query:async(sql,args)=>{
  assert.match(sql,/expires_at>\?/);
  assert.match(sql,/NOT EXISTS/);
  assert.deepEqual(args,[1000]);
  return [row('a','nomade-home-claude'),row('b','nomade-home-claude'),row('c','other')];
 }};
 const status=makeAdminGrantStatus({pool,encryptionKey:key,clock:()=>1000000});
 const result=await status(['nomade-home-claude','nomade-home-chatgpt']);
 assert.deepEqual([...result],[['nomade-home-claude',2],['nomade-home-chatgpt',0]]);
});
test('unreadable grant is unknown rather than incorrectly counted as zero',async()=>{
 const status=makeAdminGrantStatus({pool:{query:async()=>[{id_hash:'a',ciphertext:Buffer.alloc(1)}]},encryptionKey:key});
 await assert.rejects(status(['nomade-home-claude']));
});
test('owner API reports null on failure and only exposes aggregate data',async()=>{
 const clients=[{clientId:'nomade-home-claude',agentId:'nomade-claude-reader',redirectUri:'https://example.invalid/callback',scopes:['mcp:read']}];
 const pool={query:async()=>[]};
 const api=makeAdminApi({pool,clients,environment:'home',grantStatus:async()=>{throw Error('unavailable')}});
 const unavailable=await api.agents();
 assert.equal(unavailable.grant_status_available,false);
 assert.equal(unavailable.agents[0].active_grants,null);
 const active=await makeAdminApi({pool,clients,environment:'home',grantStatus:async()=>new Map([['nomade-home-claude',2]])}).agents();
 assert.equal(active.grant_status_available,true);
 assert.equal(active.agents[0].active_grants,2);
 assert.equal(active.agents[0].callback_host,'example.invalid');
 assert.equal(active.agents[0].callback_uri,undefined);
 assert.doesNotMatch(JSON.stringify(active),/ciphertext|grant_ref|accountId|access_token/);
});

test('owner API rejects unknown client identities, extra fields and unsupported environments',async()=>{
 const calls=[];
 const client={clientId:'nomade-home-claude',agentId:'nomade-claude-reader',scopes:['mcp:read']};
 const options={pool:{query:async()=>[]},clients:[client],grantRevoke:async id=>{calls.push(id);return {complete:true,revoked:1}}};
 const api=makeAdminApi({...options,environment:'home'});
 assert.equal((await api.agents()).revocation_available,true);
 for(const body of [{},{client_id:'other'},{client_id:client.clientId,grant_ref:'a'.repeat(64)}])await assert.rejects(api.revokeAgent(body));
 assert.deepEqual(calls,[]);
 assert.deepEqual(await api.revokeAgent({client_id:client.clientId}),{complete:true,revoked:1});
 assert.deepEqual(calls,[client.clientId]);
 await assert.rejects(makeAdminApi(options).revokeAgent({client_id:client.clientId}));
});
