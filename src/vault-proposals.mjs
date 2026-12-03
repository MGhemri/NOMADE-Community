import {randomUUID,randomBytes,createHash,createCipheriv,createDecipheriv,hkdfSync} from 'node:crypto';
import {scan} from './memory.mjs';
import {problem} from './operation-journal.mjs';
import {HOME_PROPOSER_IDENTITIES, isHomeMemoryClient} from './home-agent-ids.mjs';
import {projectInitPath, projectInitPrefix} from './project-init.mjs';
import {buildProposal} from './doc-report.mjs';
// 'owner-ui-proposer' is reachable only from the authenticated owner admin UI
// (src/admin-api.mjs). No OAuth client maps to it (see test/admin-api.test.mjs).
const identities=Object.freeze({'chatgpt-vault-proposer':'obs-vault-chatgpt-proposer','antigravity-vault-proposer':'obs-vault-antigravity-proposer','claude-vault-proposer':'obs-vault-claude-proposer',...HOME_PROPOSER_IDENTITIES,'owner-ui-proposer':'owner-admin-ui'});
const str={type:'string'},integer={type:'integer'};
const spec=(properties,required,readOnly,description)=>({scope:'propose',properties,required,readOnly,openWorld:false,description});
export const MAX_PROPOSAL_BYTES=32768;
export const proposalSpecs=Object.freeze({
 vault_propose_note:spec({operation:str,target_path:str,base_commit_sha:str,proposed_content:str,rationale:str,idempotency_key:str},['operation','target_path','base_commit_sha','proposed_content','rationale','idempotency_key'],false,'Save a private new-note draft only. Never publishes or modifies a local note. A report is an agent claim: to correct your own decision, target {key, version}; a different value without a target is contested.'),
 vault_submit_report:spec({report_json:str,base_commit_sha:str},['report_json','base_commit_sha'],false,'Submit a structured report as a JSON string (schema_version: 2; project_id; mission: stable string such as issue-9, 1-64 ASCII letters, digits, dots, underscores or hyphens; revision: integer 1-9999, increment for updates; at: UTC ISO seconds; source_ref; summary; completed[]; decisions[{key,text,refs?}]; blockers[]; next_actions[]; references[]; supersedes[{key,version}]). The returned proposal_id tracks the report through publication.'),
 vault_list_proposals:spec({after:integer,limit:integer},[],true,'List your own private draft metadata.'),
 vault_get_proposal:spec({proposal_id:str,offset:integer},['proposal_id'],true,'Read your own draft by UTF-8 pages.')
});
const hash=x=>createHash('sha256').update(x).digest('hex');
const sha=/^[a-f0-9]{40}$/;
const uuid=/^[a-f0-9]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const bad=()=>{throw problem(400,'Invalid proposal arguments');};
function validText(v,max){if(typeof v!=='string'||!v.trim()||Buffer.byteLength(v)>max||v.includes('\0')||Buffer.from(v).toString()!==v)bad();scan(v);}
function validate(actor,name,a,allowProjectInit){
 if(!Object.hasOwn(identities,actor?.id)||!actor.scopes?.includes('propose'))throw problem(403,'Proposal permission required');
 const s=Object.hasOwn(proposalSpecs,name)?proposalSpecs[name]:null;
 if(!s)throw problem(404,'Unknown proposal operation');
 if(!a||typeof a!=='object'||Array.isArray(a)||Object.keys(a).some(k=>!Object.hasOwn(s.properties,k))||s.required.some(k=>!Object.hasOwn(a,k)))bad();
 for(const [k,v] of Object.entries(a))if(s.properties[k].type==='string'?typeof v!=='string':!Number.isSafeInteger(v))bad();
 if(name==='vault_propose_note'){
  const init=a.target_path.startsWith(projectInitPrefix);
  if((init?(!allowProjectInit||a.operation!=='project-init'):a.operation!=='create')||!/^01_Inbox\/AI_Proposals\/[a-z0-9][a-z0-9_-]{7,100}\.md$/.test(a.target_path)||!sha.test(a.base_commit_sha)||!/^[A-Za-z0-9_-]{8,128}$/.test(a.idempotency_key))bad();
  validText(a.proposed_content,MAX_PROPOSAL_BYTES);validText(a.rationale,1000);
 }
 if(a.proposal_id!==undefined&&!uuid.test(a.proposal_id))bad();
 if(a.offset!==undefined&&a.offset<0||a.after!==undefined&&(a.after<0||a.after>4294967295)||a.limit!==undefined&&(a.limit<1||a.limit>20))bad();
}
const fields='seq,proposal_id,author_agent,oauth_client_id,target_path,base_commit_sha,proposed_sha256,created_at,fingerprint';
const metadata=r=>({seq:Number(r.seq),proposal_id:r.proposal_id,author_agent:r.author_agent,oauth_client_id:r.oauth_client_id,target_path:r.target_path,base_commit_sha:r.base_commit_sha,proposed_sha256:r.proposed_sha256,status:'draft',created_at:r.created_at});
const aad=r=>Buffer.from(JSON.stringify([r.proposal_id,r.author_agent,r.oauth_client_id,r.target_path,r.base_commit_sha,r.proposed_sha256,r.fingerprint]));
export class VaultProposalJournal{
 constructor({pool,reader,encryptionKey,capacity=250,allowProjectInit=false}){
  if(!Number.isSafeInteger(capacity)||capacity<1||capacity>250)throw Error('Invalid proposal capacity');this.capacity=capacity;
  if(!Buffer.isBuffer(encryptionKey)||encryptionKey.length!==32)throw Error('Explicit proposal encryption required');
  this.pool=pool;this.reader=reader;this.allowProjectInit=allowProjectInit;
  this.key=Buffer.from(hkdfSync('sha256',encryptionKey,Buffer.from('aimh-vault-proposals-v1'),Buffer.from('draft-encryption'),32));
 }
 // The grant proof (hash of the OAuth grant id, never a token) and the consent generation live INSIDE the authenticated ciphertext:
 // no schema change, tamper-evident, bound to this proposal_id by the AAD. Present for the Home proposer only.
 seal(row,a,proof=null){const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',this.key,iv);c.setAAD(aad(row));return Buffer.concat([iv,c.update(JSON.stringify({content:a.proposed_content,rationale:a.rationale,...(proof?{grant_ref:proof.grant_ref,consent_ref:proof.consent_ref}:{})}),'utf8'),c.final(),c.getAuthTag()]);}
 open(row){
  try{const b=Buffer.from(row.ciphertext);if(b.length<28||b.length>220000)throw Error('Invalid ciphertext');const d=createDecipheriv('aes-256-gcm',this.key,b.subarray(0,12));d.setAAD(aad(row));d.setAuthTag(b.subarray(-16));const p=JSON.parse(Buffer.concat([d.update(b.subarray(12,-16)),d.final()]).toString('utf8'));validText(p.content,MAX_PROPOSAL_BYTES);validText(p.rationale,1000);if(hash(p.content)!==row.proposed_sha256)throw Error('Invalid hash');return p;}catch{throw problem(503,'Proposal unavailable');}
 }
 async call(actor,name,a,{beforeCreate}={}){
  validate(actor,name,a,this.allowProjectInit);const id=actor.id;
  if(name==='vault_submit_report'){
   validText(a.report_json,MAX_PROPOSAL_BYTES);
   let report;try{report=JSON.parse(a.report_json);}catch{throw problem(400,'Invalid report JSON');}
   if(report?.schema_version!==2)throw problem(400,'Structured submission requires schema_version 2');
   a=buildProposal(report,{agent:id,baseCommit:a.base_commit_sha});name='vault_propose_note';
   validate(actor,name,a,this.allowProjectInit);
  }
  if(name==='vault_list_proposals'){
   const rows=await this.pool.query('SELECT '+fields+' FROM aimh_vault_proposals WHERE author_agent=? AND seq>? ORDER BY seq LIMIT ?',[id,a.after??0,(a.limit??10)+1]);
   const limit=a.limit??10,items=rows.slice(0,limit).map(metadata);return {proposals:items,next_after:rows.length>limit?items.at(-1).seq:null};
  }
  if(name==='vault_get_proposal'){
   const rows=await this.pool.query('SELECT '+fields+',ciphertext FROM aimh_vault_proposals WHERE author_agent=? AND proposal_id=?',[id,a.proposal_id]);
   if(rows.length!==1)throw problem(404,'Proposal unavailable');
   const row=rows[0],p=this.open(row),raw=Buffer.from(p.content),offset=a.offset??0;
   if(offset>=raw.length||offset>0&&(raw[offset]&0xc0)===0x80)bad();
   let end=Math.min(raw.length,offset+16384);while(end<raw.length&&(raw[end]&0xc0)===0x80)end--;
   return {proposal:{...metadata(row),rationale:p.rationale,content:raw.subarray(offset,end).toString('utf8'),offset,next_offset:end===raw.length?null:end,bytes:raw.length}};
  }
  const fingerprint=hash(JSON.stringify([a.operation,a.target_path,a.base_commit_sha,a.proposed_content,a.rationale]));
  const lookup=async db=>{const rows=await db.query('SELECT '+fields+' FROM aimh_vault_proposals WHERE author_agent=? AND idempotency_key=?',[id,a.idempotency_key]);if(!rows.length)return null;if(rows[0].fingerprint!==fingerprint)throw problem(409,'Idempotency key reused');return metadata(rows[0]);};
  const replay=await lookup(this.pool);if(replay)return replay;
  if(a.base_commit_sha!==this.reader.commit)throw problem(409,'Approved base changed');
  beforeCreate?.();
  const snap=await this.reader.snapshot();
  if(a.base_commit_sha!==this.reader.commit)throw problem(409,'Approved base changed');
  const target=a.operation==='project-init'?projectInitPath(a.target_path.slice(projectInitPrefix.length,-3)):a.target_path;
  const p=target.toLowerCase();
  for(const [path,e] of snap.entries){const q=path.toLowerCase();if(q===p||q.startsWith(p+'/')||p.startsWith(q+'/')&&(e.type!=='tree'||!target.startsWith(path+'/')))throw problem(409,'Target path conflicts with approved tree');}
  const conn=await this.pool.getConnection();
  try{
   await conn.beginTransaction();
   if((await conn.query('SELECT id FROM aimh_vault_proposal_guard WHERE id=1 FOR UPDATE')).length!==1)throw problem(503,'Proposal journal unavailable');
   const existing=await lookup(conn);if(existing){await conn.commit();return existing;}
   if(Number((await conn.query('SELECT COUNT(*) AS n FROM aimh_vault_proposals'))[0].n)>=this.capacity)throw problem(503,'Proposal capacity reached');
   const proof=typeof actor.grantRef==='string'&&/^[a-f0-9]{64}$/.test(actor.grantRef)&&typeof actor.consentRef==='string'&&/^[a-f0-9]{64}$/.test(actor.consentRef)?{grant_ref:actor.grantRef,consent_ref:actor.consentRef}:null;
   const row={proposal_id:randomUUID(),author_agent:id,oauth_client_id:isHomeMemoryClient(id, actor.clientId) ? actor.clientId : identities[id],target_path:a.target_path,base_commit_sha:a.base_commit_sha,proposed_sha256:hash(a.proposed_content),fingerprint};
   await conn.query('INSERT INTO aimh_vault_proposals(proposal_id,author_agent,oauth_client_id,target_path,base_commit_sha,proposed_sha256,fingerprint,idempotency_key,ciphertext) VALUES (?,?,?,?,?,?,?,?,?)',[row.proposal_id,id,row.oauth_client_id,row.target_path,row.base_commit_sha,row.proposed_sha256,fingerprint,a.idempotency_key,this.seal(row,a,proof)]);
   const result=await lookup(conn);await conn.commit();return result;
  }catch(e){try{await conn.rollback();}catch{conn.destroy();}throw e;}finally{try{await conn.release();}catch{}}
 }
}
