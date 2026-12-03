import {createHash} from 'node:crypto';
// Sandbox-only opt-in. No permanent access tokens or implicit offline consent.
// The resource server still accepts only mcp:read, not offline_access.
export const REFRESH_CHAIN_SECONDS=86400;
export function refreshTtl(_ctx,token){
 const now=Math.floor(Date.now()/1000);
 if(!Number.isSafeInteger(token.iiat)||token.iiat>now||token.iiat<1)throw Error('Invalid refresh chain');
 return Math.max(1,Math.min(REFRESH_CHAIN_SECONDS,token.iiat+REFRESH_CHAIN_SECONDS-now));
}
export function exactResource(value,resource){
 return value===resource||Array.isArray(value)&&value.length===1&&value[0]===resource;
}
export function mayIssueRefresh(enabled,cloudId,client,source){
 return enabled===true&&client.clientId===cloudId&&client.grantTypeAllowed('refresh_token')&&source.scopes.has('offline_access');
}
// Per-client refresh policy (opt-in). Pure read-only public clients (mcp:read)
// and explicitly opted-in Hub clients (mcp:read + mcp:handoff on the injected legacy vault resource,
// with allowHubRelay:true) may hold a bounded refresh chain: absolute max 30 d
// (iiat) and inactivity max (7 d max for Hub clients). Never document write,
// proposals, or admin.
export const MAX_CHAIN_SECONDS=30*86400,HUB_MAX_IDLE_SECONDS=7*86400,MIN_POLICY_SECONDS=3600;
export function refreshPolicyHash(client,policy){
 return createHash('sha256').update(JSON.stringify([
  client.clientId,
  client.resource||'sandbox',
  [...client.scopes].sort(),
  policy.chainSeconds,
  policy.idleSeconds,
  policy.requireOfflineAccess,
  policy.allowHubRelay===true,
  ...(policy.rolling ? ['rolling'] : [])
 ])).digest('hex');
}
// Home refresh proof: bound to the issuer that recorded it and inside its absolute chain.
export function matchesHomeRefreshConsent(proof,{issuer,chainSeconds},now=Math.floor(Date.now()/1000)){
 if(!proof||proof.issuer!==issuer)return false;
 const granted=proof.consentedAt;
 return Number.isSafeInteger(granted)&&granted>0&&Number.isSafeInteger(now)&&Number.isSafeInteger(chainSeconds)&&chainSeconds>0
   &&granted<=now&&now-granted<chainSeconds;
}
export function parseRefreshClients(value,clients,hubVaultResource=null){
 if(value===undefined)return new Map();
 if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Invalid refresh policy');
 const out=new Map();
 for(const [clientId,p] of Object.entries(value)){
  const c=clients.get(clientId);
  if(!p||typeof p!=='object'||Object.keys(p).some(k=>!['chainSeconds','idleSeconds','requireOfflineAccess','allowHubRelay'].includes(k)))throw Error('Invalid refresh policy');
  const allowHubRelay=p.allowHubRelay===true;
  if(p.allowHubRelay!==undefined&&typeof p.allowHubRelay!=='boolean')throw Error('Invalid refresh policy');
  const isReadOnly=c&&Array.isArray(c.scopes)&&c.scopes.length>0&&c.scopes.every(s=>s==='mcp:read');
  const isHubVault=c&&allowHubRelay&&hubVaultResource!==null&&c.resource===hubVaultResource&&Array.isArray(c.scopes)&&c.scopes.length>0&&c.scopes.every(s=>s==='mcp:read'||s==='mcp:handoff')&&c.scopes.includes('mcp:read');
  if(!c||typeof c.redirectUri!=='string'||(!isReadOnly&&!isHubVault))throw Error('Refresh only for registered read-only clients');
  if(p.requireOfflineAccess!==undefined&&typeof p.requireOfflineAccess!=='boolean')throw Error('Invalid refresh policy');
  const requireOfflineAccess=p.requireOfflineAccess??true;
  if(!requireOfflineAccess&&!allowHubRelay)throw Error('Invalid refresh policy');
  const {chainSeconds,idleSeconds}=p;
  const maxIdle=allowHubRelay?Math.min(HUB_MAX_IDLE_SECONDS,chainSeconds):chainSeconds;
  if(!Number.isSafeInteger(chainSeconds)||chainSeconds<MIN_POLICY_SECONDS||chainSeconds>MAX_CHAIN_SECONDS||!Number.isSafeInteger(idleSeconds)||idleSeconds<MIN_POLICY_SECONDS||idleSeconds>maxIdle)throw Error('Refresh bounds out of range');
  out.set(clientId,Object.freeze({chainSeconds,idleSeconds,requireOfflineAccess,...(allowHubRelay?{allowHubRelay:true}:{})}));
 }
 return out;
}
export function policyRefreshTtl(policy,token,now=Math.floor(Date.now()/1000)){
 if(!policy)throw Error('No refresh policy');
 if(!Number.isSafeInteger(token.iiat)||token.iiat>now||token.iiat<1)throw Error('Invalid refresh chain');
 if(policy.rolling)return policy.idleSeconds;
 // The Grant itself expires at the chain bound, so a 1 s floor cannot extend it.
 return Math.max(1,Math.min(policy.idleSeconds,token.iiat+policy.chainSeconds-now));
}
