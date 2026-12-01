import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseChatGPTClient} from '../src/chatgpt-client.mjs';
test('ChatGPT uses an explicit callback with separate read-only identity',()=>{
 assert.equal(parseChatGPTClient(undefined),null);
 for(const url of ['https://chatgpt.com/connector_platform_oauth_redirect','https://chatgpt.com/connector/oauth/callback-fixture']) {
  const c=parseChatGPTClient(url);
  assert.equal(c.clientId,'obs-chatgpt-reader');assert.equal(c.agentId,'chatgpt-sandbox-reader');assert.equal(c.redirectUri,url);assert.deepEqual(c.scopes,['mcp:read']);
 }
 for(const url of ['https://chatgpt.com.evil.invalid/connector_platform_oauth_redirect','https://chatgpt.com/connector/oauth/*','http://chatgpt.com/connector/oauth/id','https://chatgpt.com/connector/oauth/id?next=elsewhere','https://chatgpt.com/connector/oauth/id#fragment','https://chatgpt.com:444/connector/oauth/id','https://evil@chatgpt.com/connector/oauth/id','https://chatgpt.com/connector/oauth/id/extra',null])assert.throws(()=>parseChatGPTClient(url));
});
