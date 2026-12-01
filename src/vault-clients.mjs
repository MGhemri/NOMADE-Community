import {parseChatGPTClient} from './chatgpt-client.mjs';
export const ANTIGRAVITY_LOCAL_CALLBACK='https://antigravity.google/oauth-callback';
export const ANTIGRAVITY_REMOTE_CALLBACK='https://antigravity.google.com/oauth/callback';
// Claude Code (CLI/IDE, local): pre-registered public client, fixed loopback port
// (`claude mcp add --transport http --client-id obs-hub-claude-code --callback-port 18960 ...`).
// Claude Code builds http://localhost:PORT/callback; keep the exact string.
export const CLAUDE_CODE_LOCAL_CALLBACK='http://localhost:18960/callback';
export const HUB_AGENT_IDS=Object.freeze(['chatgpt-hub-agent','antigravity-hub-agent','antigravity-app-agent','antigravity-remote-agent','claude-hub-agent','claude-code-agent']);
// Single source for approved-vault read identities (pure readers + Hub agents).
export const VAULT_READER_IDS=Object.freeze(['chatgpt-vault-reader','antigravity-vault-reader','claude-vault-reader',...HUB_AGENT_IDS]);
export function vaultClients({legacyHub=null,vaultEnabled=false,vaultChatgptRedirectUri,vaultAntigravityRedirectUri,vaultProposeEnabled=false,vaultClaudeProposeEnabled=false,vaultClaudeEnabled=false,vaultRelayEnabled=false,vaultAntigravityAppEnabled=false,vaultAntigravityRemoteEnabled=false,vaultClaudeCodeEnabled=false}){
 if(typeof vaultRelayEnabled!=='boolean'||vaultRelayEnabled&&!vaultEnabled)throw Error('Explicit relay switch required');
 if(typeof vaultAntigravityAppEnabled!=='boolean'||vaultAntigravityAppEnabled&&!vaultRelayEnabled)throw Error('Explicit Antigravity local app switch required');
 if(typeof vaultAntigravityRemoteEnabled!=='boolean'||vaultAntigravityRemoteEnabled&&!vaultRelayEnabled)throw Error('Explicit Antigravity remote switch required');
 if(typeof vaultClaudeCodeEnabled!=='boolean'||vaultClaudeCodeEnabled&&!vaultRelayEnabled)throw Error('Explicit Claude Code switch required');
 if(typeof vaultClaudeEnabled!=='boolean'||vaultClaudeEnabled&&!vaultEnabled)throw Error('Explicit Claude reader switch required');
 if(typeof vaultProposeEnabled!=='boolean'||vaultProposeEnabled&&!vaultEnabled)throw Error('Explicit proposal switch required');
 if(typeof vaultClaudeProposeEnabled!=='boolean'||vaultClaudeProposeEnabled&&!vaultProposeEnabled)throw Error('Explicit Claude proposal switch required');
 if(typeof vaultEnabled!=='boolean')throw Error('Explicit vault switch required');
 if(!vaultEnabled){if(vaultChatgptRedirectUri!==undefined||vaultAntigravityRedirectUri!==undefined)throw Error('Vault disabled');return [];}
 // Legacy Hub clients only: their audience is the injected legacy vault resource.
 if(typeof legacyHub?.vaultResource!=='string')throw Error('Explicit legacy vault resource required');
 const VAULT_RESOURCE=legacyHub.vaultResource;
 const cloud=parseChatGPTClient(vaultChatgptRedirectUri);
 if(!cloud||vaultAntigravityRedirectUri!=='http://127.0.0.1:18954/callback')throw Error('Exact vault callbacks required');
 const readers=[{clientId:'obs-vault-chatgpt-reader',agentId:'chatgpt-vault-reader',redirectUri:cloud.redirectUri,scopes:['mcp:read'],resource:VAULT_RESOURCE},{clientId:'obs-vault-antigravity-reader',agentId:'antigravity-vault-reader',redirectUri:vaultAntigravityRedirectUri,scopes:['mcp:read'],resource:VAULT_RESOURCE}];
 if(vaultClaudeEnabled)readers.push({clientId:'obs-vault-claude-reader',agentId:'claude-vault-reader',redirectUri:'https://claude.ai/api/mcp/auth_callback',scopes:['mcp:read'],resource:VAULT_RESOURCE});
 if(vaultProposeEnabled)readers.push({clientId:'obs-vault-chatgpt-proposer',agentId:'chatgpt-vault-proposer',redirectUri:cloud.redirectUri,scopes:['mcp:propose'],resource:VAULT_RESOURCE},{clientId:'obs-vault-antigravity-proposer',agentId:'antigravity-vault-proposer',redirectUri:'http://127.0.0.1:18956/callback',scopes:['mcp:propose'],resource:VAULT_RESOURCE});
 // Claude proposer: its own opt-in (independent of the Claude reader), mcp:propose only, no refresh, same callback as the Claude connector.
 if(vaultClaudeProposeEnabled)readers.push({clientId:'obs-vault-claude-proposer',agentId:'claude-vault-proposer',redirectUri:'https://claude.ai/api/mcp/auth_callback',scopes:['mcp:propose'],resource:VAULT_RESOURCE});
 if(vaultRelayEnabled){
  readers.push({clientId:'obs-hub-chatgpt',agentId:'chatgpt-hub-agent',redirectUri:cloud.redirectUri,scopes:['mcp:read','mcp:handoff'],resource:VAULT_RESOURCE},{clientId:'obs-hub-antigravity',agentId:'antigravity-hub-agent',redirectUri:'http://127.0.0.1:18958/callback',scopes:['mcp:read','mcp:handoff'],resource:VAULT_RESOURCE});
  if(vaultAntigravityAppEnabled)readers.push({clientId:'obs-hub-antigravity-app',agentId:'antigravity-app-agent',redirectUri:ANTIGRAVITY_LOCAL_CALLBACK,scopes:['mcp:read','mcp:handoff'],resource:VAULT_RESOURCE});
  if(vaultAntigravityRemoteEnabled)readers.push({clientId:'obs-hub-antigravity-remote',agentId:'antigravity-remote-agent',redirectUri:ANTIGRAVITY_REMOTE_CALLBACK,scopes:['mcp:read','mcp:handoff'],resource:VAULT_RESOURCE});
  if(vaultClaudeEnabled)readers.push({clientId:'obs-hub-claude',agentId:'claude-hub-agent',redirectUri:'https://claude.ai/api/mcp/auth_callback',scopes:['mcp:read','mcp:handoff'],resource:VAULT_RESOURCE});
  if(vaultClaudeCodeEnabled)readers.push({clientId:'obs-hub-claude-code',agentId:'claude-code-agent',redirectUri:CLAUDE_CODE_LOCAL_CALLBACK,scopes:['mcp:read','mcp:handoff'],resource:VAULT_RESOURCE});
 }
 return readers;
}
