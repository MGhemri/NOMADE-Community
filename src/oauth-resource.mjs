import {oauthActor} from './oauth-policy.mjs';
import {problem} from './operation-journal.mjs';
import {homeFixtureIdentity} from './home-fixture-identity.mjs';
import {homeConnectorIdentity} from './home-connector-identity.mjs';

const scopes=['mcp:read','mcp:write','mcp:handoff','mcp:propose'];
// Only a local, isolated authorization server is supported here. The logical
// HTTPS audience is synthetic; no real domain or reverse proxy is configured.
export function createOAuthResource({issuer,introspectionClientId,introspectionClientSecret,clients,account,fetchImpl=globalThis.fetch,secure=false,internalIntrospect=null,vaultResource=false,vaultRelayEnabled=false,homeFixtureOrigin,homeConnectorOrigin,homeProposer=false,homeMemory=false,legacyHub=null}){
 if(homeConnectorOrigin!==undefined&&homeFixtureOrigin!==undefined)throw Error('Separate Home profiles required');
 const home=homeConnectorOrigin!==undefined?homeConnectorIdentity(homeConnectorOrigin)
   :homeFixtureOrigin===undefined?null:homeFixtureIdentity(homeFixtureOrigin);
 if(typeof vaultResource!=='boolean'||vaultResource&&!secure||typeof vaultRelayEnabled!=='boolean'||vaultRelayEnabled&&!vaultResource)throw Error('Secure vault resource required');
 if(home&&(!secure||!vaultResource||vaultRelayEnabled||typeof internalIntrospect!=='function'))throw Error('Home must use internal read-only introspection');
 if(typeof homeProposer!=='boolean'||homeProposer&&(homeConnectorOrigin===undefined||typeof home?.proposeResource!=='string'))throw Error('Home proposal resource requires the Home connector');
 if(homeMemory&&(homeConnectorOrigin===undefined||homeProposer))throw Error('Invalid combined Home resource');
 const hub=()=>{if(!legacyHub||typeof legacyHub.origin!=='string'||typeof legacyHub.resource!=='string'||typeof legacyHub.vaultResource!=='string')throw Error('Explicit public identity required');return legacyHub;};
 const resource=(homeProposer?home.proposeResource:home?.resource)??(secure?(vaultResource?hub().vaultResource:hub().resource):'https://synthetic.invalid/mcp');
 const u=new URL(issuer);
 if(secure?(u.href!==(home?.origin??hub().origin)+'/'):(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||!u.port||u.pathname!=='/'||u.search||u.hash||u.username||u.password))throw Error('Loopback issuer required');
 if(typeof introspectionClientId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(introspectionClientId)||typeof introspectionClientSecret!=='string'||!/^[A-Za-z0-9_-]{32,128}$/.test(introspectionClientSecret)||!(clients instanceof Map)||typeof account!=='string'||!account||clients.has(introspectionClientId))throw Error('Invalid introspection configuration');
 const policy=new Map();
 const ids=new Set();
 const vaultAllowed=vaultRelayEnabled?['mcp:read','mcp:propose','mcp:handoff']:['mcp:read','mcp:propose'];
 for(const [clientId,c] of clients){
  if(typeof clientId!=='string'||!clientId||!c||typeof c.id!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(c.id)||(ids.has(c.id)&&!homeMemory)||!Array.isArray(c.scopes)||!c.scopes.length||c.scopes.some(s=>!scopes.includes(s)||s==='mcp:propose'&&!vaultResource||vaultResource&&!vaultAllowed.includes(s)))throw Error('Invalid client policy');
  const combined=homeMemory&&c.scopes.length===2&&c.scopes[0]==='mcp:read'&&c.scopes[1]==='mcp:propose';
  if(home&&!combined&&(c.scopes.length!==1||c.scopes[0]!==(homeProposer?'mcp:propose':'mcp:read')))throw Error(homeProposer?'Home proposal-only client required':'Home read-only client required');
  ids.add(c.id);policy.set(clientId,{id:c.id,scopes:[...c.scopes]});
 }
 if(policy.size===0&&(homeConnectorOrigin===undefined||homeProposer))throw Error('No resource clients configured');
 const activeScopes=scopes.filter(s=>[...policy.values()].some(c=>c.scopes.includes(s)));
 if(internalIntrospect!==null&&typeof internalIntrospect!=='function')throw Error('Invalid internal introspection');
 const basic=Buffer.from(introspectionClientId+':'+introspectionClientSecret).toString('base64');
 return {
  metadata:{resource,authorization_servers:[u.origin],scopes_supported:activeScopes,bearer_methods_supported:['header']},
  async authenticate(req){
   if(policy.size===0)return null; // An unenrolled Home serves discovery and the owner console only.
   const h=req.headers.authorization;
   if(typeof h!=='string'||!/^Bearer [A-Za-z0-9._~+/-]{20,4096}={0,2}$/.test(h))return null;
   let claims;
   try{
    if(internalIntrospect){claims=await internalIntrospect({authorization:'Basic '+basic,token:h.slice(7)});}
    else{
    const r=await fetchImpl(u.origin+'/token/introspection',{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),headers:{Authorization:'Basic '+basic,'Content-Type':'application/x-www-form-urlencoded',Accept:'application/json'},body:new URLSearchParams({token:h.slice(7),token_type_hint:'access_token'})});
    if(!r.ok)throw Error('Introspection rejected');
    claims=await r.json();
    }
   }catch{throw problem(503,'Authorization service unavailable');}
   // No positive cache: revocation checked on each request. A request already
   // authorized may still complete; revocation is not cancellation.
   return oauthActor({claims,resource,clients:policy,account});
  }
 };
}
