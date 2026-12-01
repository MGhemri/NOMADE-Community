import {createHash,timingSafeEqual} from 'node:crypto';
import {problem} from './operation-journal.mjs';
const hash=t=>createHash('sha256').update(t).digest('hex');
function number(v){const n=Number(v);if(!Number.isSafeInteger(n)||n<0)throw problem(503,'Invalid status count');return n;}
export async function readAdminStatus(pool){
 // Only counts. No identities, documents, access token hashes, ciphertext,
 // operation fingerprints, raw error messages or environment configuration.
 const queries=[
  ["activeAgents","SELECT COUNT(DISTINCT agent_id) AS n FROM aimh_agent_tokens WHERE revoked_at IS NULL AND expires_at>UTC_TIMESTAMP(6)"],
  ["pendingCas","SELECT COUNT(*) AS n FROM aimh_cas_operations WHERE state='unknown'"],
  ["appliedCas","SELECT COUNT(*) AS n FROM aimh_cas_operations WHERE state='applied'"],
  ["oauthRecords","SELECT COUNT(*) AS n FROM aimh_oidc_store WHERE expires_at IS NULL OR expires_at>UNIX_TIMESTAMP()"]
 ];
 const result={mode:'synthetic-admin',counts:{}};
 try{for(const [label,sql] of queries){const rows=await pool.query(sql);if(rows.length!==1)throw Error('Invalid count');result.counts[label]=number(rows[0].n);}}
 catch{throw problem(503,'Administration status unavailable');}
 return result;
}
export function createAdminStatusHandler({pool,adminTokenHash}){
 if(typeof adminTokenHash!=='string'||!/^[a-f0-9]{64}$/.test(adminTokenHash))throw Error('Separate admin credential required');
 const expected=Buffer.from(adminTokenHash,'hex');
 return async req=>{
  const h=req.headers.authorization;
  if(typeof h!=='string'||!/^Bearer [A-Za-z0-9_-]{43}$/.test(h)||!timingSafeEqual(Buffer.from(hash(h.slice(7)),'hex'),expected))return null;
  return readAdminStatus(pool);
 };
}
