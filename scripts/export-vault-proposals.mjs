import {createDecipheriv,createHash,hkdfSync} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import mariadb from 'mariadb';
import {scan} from '../src/memory.mjs';
import {MAX_PROPOSAL_BYTES} from '../src/vault-proposals.mjs';

// Owner-only local export of encrypted private proposals from MariaDB.
// Exports strictly into an isolated staging directory outside the original vault and outside Git.
// Never writes to the original vault, never auto-publishes, never copies data into Sandbox.
function arg(flag){const i=process.argv.indexOf(flag);return i>0&&i+1<process.argv.length?process.argv[i+1]:null;}
const hash=b=>createHash('sha256').update(b).digest('hex');
const gitBlobSha1=b=>createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${b.length}\0`),b])).digest('hex');
const aad=r=>Buffer.from(JSON.stringify([r.proposal_id,r.author_agent,r.oauth_client_id,r.target_path,r.base_commit_sha,r.proposed_sha256,r.fingerprint]));

const configPath=arg('--config');
const outDir=arg('--out');
if(!configPath||!outDir){
 console.error('Usage: node scripts/export-vault-proposals.mjs --config <private-config.json> --out <private-staging-dir>');
 process.exit(2);
}

const cfg=JSON.parse(await fs.readFile(configPath,'utf8'));
const encKey=Buffer.from(cfg.authorization.encryptionKey,'base64url');
if(encKey.length!==32)throw Error('Invalid encryption key');
const key=Buffer.from(hkdfSync('sha256',encKey,Buffer.from('aimh-vault-proposals-v1'),Buffer.from('draft-encryption'),32));

const pool=mariadb.createPool({host:cfg.db.host,port:cfg.db.port||3306,user:cfg.db.user,password:cfg.db.password,database:cfg.db.database,connectionLimit:2,timezone:'Z'});
try{
 const rows=await pool.query('SELECT seq,proposal_id,author_agent,oauth_client_id,target_path,base_commit_sha,proposed_sha256,fingerprint,ciphertext,created_at FROM aimh_vault_proposals ORDER BY seq');
 await fs.mkdir(outDir,{recursive:true});
 const exported=[];
 for(const r of rows){
  const b=Buffer.from(r.ciphertext);
  const d=createDecipheriv('aes-256-gcm',key,b.subarray(0,12));
  d.setAAD(aad(r));d.setAuthTag(b.subarray(-16));
  const payload=JSON.parse(Buffer.concat([d.update(b.subarray(12,-16)),d.final()]).toString('utf8'));
  const raw=Buffer.from(payload.content,'utf8');
  if(raw.length>MAX_PROPOSAL_BYTES||hash(raw)!==r.proposed_sha256)throw Error('Integrity check failed for '+r.proposal_id);
  scan(payload.content);scan(payload.rationale);
  const outFile=path.join(outDir,r.proposal_id+'--'+path.basename(r.target_path));
  await fs.writeFile(outFile,raw,{mode:0o600});
  const proof=/^[a-f0-9]{64}$/.test(payload.grant_ref??'')&&/^[a-f0-9]{64}$/.test(payload.consent_ref??'')?{grant_ref:payload.grant_ref,consent_ref:payload.consent_ref}:{};
  exported.push({seq:Number(r.seq),proposal_id:r.proposal_id,author_agent:r.author_agent,target_path:r.target_path,base_commit_sha:r.base_commit_sha,bytes:raw.length,sha256:r.proposed_sha256,git_blob_sha1:gitBlobSha1(raw),created_at:r.created_at,exported_file:path.basename(outFile),...proof});
 }
 await fs.writeFile(path.join(outDir,'export-manifest.json'),JSON.stringify({exported_at:new Date().toISOString(),count:exported.length,proposals:exported},null,2),{mode:0o600});
 console.log(JSON.stringify({exported_count:exported.length,verified_sha256:exported.length},null,2));
}finally{
 await pool.end();
}
