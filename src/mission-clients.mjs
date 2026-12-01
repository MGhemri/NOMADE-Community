import {parseChatGPTClient} from './chatgpt-client.mjs';
export const agents=Object.freeze(['chatgpt-sandbox-reader','antigravity-sandbox-agent']);
export function missionClients({chatgptRedirectUri,missionEnabled=false,antigravityRedirectUri,chatgptRefreshEnabled=false}){
 const cloud=parseChatGPTClient(chatgptRedirectUri);
 if(typeof missionEnabled!=='boolean')throw Error('Invalid mission switch');
 if(!missionEnabled){if(antigravityRedirectUri!==undefined)throw Error('Mission mode disabled');return {cloud,anti:null};}
 if(!cloud||chatgptRefreshEnabled!==false||antigravityRedirectUri!=='http://127.0.0.1:18952/callback')throw Error('Explicit isolated mission configuration required');
 return {cloud:{...cloud,scopes:['mcp:read','mcp:handoff']},anti:{clientId:'obs-antigravity-agent',agentId:agents[1],redirectUri:antigravityRedirectUri,scopes:['mcp:read','mcp:handoff']}};
}
