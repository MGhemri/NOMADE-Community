// Resource server-side policy, with a trusted introspector supplied by the
// authorization server integration. Not an OAuth provider or JWT parser.
const scopeMap=Object.freeze({'mcp:read':'read','mcp:write':'write','mcp:handoff':'handoff','mcp:propose':'propose'});
export function oauthActor({claims,resource,clients,account,now=Math.floor(Date.now()/1000)}){
 if(!claims||claims.active!==true||!Number.isSafeInteger(claims.exp)||claims.exp<=now||typeof claims.sub!=='string'||claims.sub!==account||typeof claims.client_id!=='string'||typeof claims.scope!=='string'||typeof resource!=='string'||!resource.startsWith('https://'))return null;
 // Require an exact single audience. No token forwarding to another service.
 if(claims.aud!==resource&&!(Array.isArray(claims.aud)&&claims.aud.length===1&&claims.aud[0]===resource))return null;
 const client=clients.get(claims.client_id);
 if(!client||typeof client.id!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(client.id)||!Array.isArray(client.scopes))return null;
 const scopes=claims.scope.split(/\s+/).filter(Boolean);
 if(!scopes.length||scopes.some(s=>!Object.hasOwn(scopeMap,s)||!client.scopes.includes(s)))return null;
 const actor=Object.defineProperty({id:client.id,scopes:[...new Set(scopes.map(s=>scopeMap[s]))]},'clientId',{value:claims.client_id,enumerable:false});
 // Hash of the OAuth grant (never a bearer), only when the internal introspector supplied it.
 if(typeof claims.grant_ref==='string'&&/^[a-f0-9]{64}$/.test(claims.grant_ref))Object.defineProperty(actor,'grantRef',{value:claims.grant_ref,enumerable:false});
 return actor;
}
