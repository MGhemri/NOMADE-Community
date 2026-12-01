// Explicit second client for the private ChatGPT Sandbox plugin.
// The exact callback comes from the host connection management page.
// No DCR, wildcard, automatic redirect learning or arbitrary HTTPS origins.
export const chatgptClientId='obs-chatgpt-reader';
export function parseChatGPTClient(redirectUri){
 if(redirectUri===undefined)return null;
 if(typeof redirectUri!=='string'||redirectUri.length>512)throw Error('Exact ChatGPT callback required');
 const u=new URL(redirectUri);
 if(u.origin!=='https://chatgpt.com'||u.username||u.password||u.search||u.hash||u.href!==redirectUri||
 !(u.pathname==='/connector_platform_oauth_redirect'||/^\/connector\/oauth\/[A-Za-z0-9_-]{1,256}$/.test(u.pathname)))throw Error('Exact ChatGPT callback required');
 return Object.freeze({clientId:chatgptClientId,redirectUri,scopes:Object.freeze(['mcp:read']),agentId:'chatgpt-sandbox-reader'});
}
