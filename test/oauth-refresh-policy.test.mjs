import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createOAuthResource} from '../src/oauth-resource.mjs';
import {mayIssueRefresh,exactResource,refreshTtl} from '../src/refresh-policy.mjs';
const common={issuer:'http://127.0.0.1:18799',introspectionClientId:'intro',introspectionClientSecret:'z'.repeat(43),account:'owner'};
test('metadata lists only configured scopes, stable order, no offline scope',()=>{
 const read={id:'reader',scopes:['mcp:read']};
 assert.deepEqual(createOAuthResource({...common,clients:new Map([['read',read]])}).metadata.scopes_supported,['mcp:read']);
 assert.deepEqual(createOAuthResource({...common,clients:new Map([['read',read],['write',{id:'writer',scopes:['mcp:handoff','mcp:write']}]])}).metadata.scopes_supported,['mcp:read','mcp:write','mcp:handoff']);
 assert.throws(()=>createOAuthResource({...common,clients:new Map()}));
});
test('refresh issuance requires explicit opt-in, correct client and offline consent',()=>{
 const cloud={clientId:'cloud',grantTypeAllowed:g=>g==='refresh_token'},source={scopes:new Set(['offline_access'])};
 assert.equal(mayIssueRefresh(true,'cloud',cloud,source),true);
 assert.equal(mayIssueRefresh(false,'cloud',cloud,source),false);
 assert.equal(mayIssueRefresh(true,'other',cloud,source),false);
 assert.equal(mayIssueRefresh(true,'cloud',cloud,{scopes:new Set()}),false);
 assert.equal(exactResource(['https://a.invalid'],'https://a.invalid'),true);
 assert.equal(exactResource(['https://a.invalid','https://b.invalid'],'https://a.invalid'),false);
 const now=Math.floor(Date.now()/1000);
 assert.ok(refreshTtl(null,{iiat:now-60})<=86340);
 assert.throws(()=>refreshTtl(null,{iiat:now+60}));
});
