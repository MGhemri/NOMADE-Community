import {makeOidcCodec} from './oidc-adapter.mjs';

// Owner-only aggregate: no token, grant reference, ciphertext or user identifier leaves the server.
// An unexpired grant is an authorization, not proof of an active remote session.
export function makeAdminGrantStatus({pool,encryptionKey,clock=Date.now}){
 const codec=makeOidcCodec(encryptionKey);
 return async clientIds=>{
  const counts=new Map(clientIds.map(id=>[id,0]));
  const now=Math.floor(clock()/1000);
  const rows=await pool.query("SELECT g.id_hash, g.ciphertext FROM aimh_oidc_store g WHERE g.kind='Grant' AND (g.expires_at IS NULL OR g.expires_at>?) AND NOT EXISTS (SELECT 1 FROM aimh_oidc_revoked_grants r WHERE r.grant_hash=g.id_hash)",[now]);
  for(const row of rows){
   const payload=codec.decrypt('Grant',row.id_hash,row.ciphertext);
   if(typeof payload?.clientId!=='string')throw Error('Unreadable grant identity');
   if(counts.has(payload.clientId))counts.set(payload.clientId,counts.get(payload.clientId)+1);
  }
  return counts;
 };
}
