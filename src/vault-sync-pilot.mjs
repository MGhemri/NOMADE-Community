import {createHash,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {MAX_NOTE_BYTES,approvedManifest} from './home-documentary-reader.mjs';
import {scan} from './memory.mjs';

const hash=b=>createHash('sha256').update(b).digest('hex');
const gitBlobSha1=b=>createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${b.length}\0`),b])).digest('hex');
const hex64=/^[a-f0-9]{64}$/;
const hex40=/^[a-f0-9]{40}$/;

export const GOVERNANCE_PATHS=new Set([
 'AGENTS.md',
 '00_Index/Memoire_Agent.md',
 '00_Index/Journal_Relais_IA.md'
]);

const HARD_RULES=[
 {name:'github_token',re:/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,255}\b|\bgithub_pat_[A-Za-z0-9_]{20,255}\b/g},
 {name:'npm_token',re:/\bnpm_[A-Za-z0-9]{20,255}\b/g},
 {name:'openai_or_api_key',re:/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,255}\b/g},
 {name:'google_api_key',re:/\bAIza[0-9A-Za-z_-]{35}\b/g},
 {name:'aws_access_key',re:/\bAKIA[0-9A-Z]{16}\b/g},
 {name:'telegram_bot_token',re:/\b[0-9]{8,12}:AA[A-Za-z0-9_-]{25,50}\b/g},
 {name:'private_key_block',re:/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g},
 {name:'bearer_token',re:/\bBearer\s+[A-Za-z0-9._~+/-]{20,4096}={0,2}\b/g},
 {name:'env_secret_assignment',re:/^([ \t]*(?:export\s+)?[A-Z0-9_]*(?:PASS(?:WORD)?|TOKEN|SECRET|API_?KEY|PRIVATE_?KEY|AUTH|COOKIE|JWT|DSN|DATABASE_URL|MYSQL_PWD|SMTP_PASS|APP_KEY)[A-Z0-9_]*\s*[:=]\s*)(.+)$/gm},
 {name:'inline_password_label',re:/((?:mot\s+de\s+passe|password|passwd|pass|mdp|token|clé\s+api|api[_ ]?key|access[_ ]?token|client[_ ]?secret|webhook[_ ]?secret|secret)\s*\*?\*?\s*[:=]\s*`?["']?)([^\s`'",;|\n[\]]{4,128})(["']?`?)/gi},
 {name:'url_with_creds',re:/((?:https?|postgres(?:ql)?|mysql|mariadb|mongodb|redis|ftp|sftp):\/\/[^:\s/]+:)([^@\s/]+)(@)/gi},
 {name:'sshpass_cmd',re:/(\bsshpass\s+-p\s+['"]?)([^\s'"]+)(['"]?)/gi},
 {name:'mysql_pass_flag',re:/(\b(?:mysql|mariadb|mysqldump)\b[^\n]*?-p['"]?)([^\s'"-][^\s'"]*)(['"]?)/gi}
];

const INFRA_RULES=[
 {name:'ssh_user_host',re:/\b(?:root|admin|rgncgdxg|ubuntu|debian)@(?:(?:\d{1,3}\.){3}\d{1,3}|[a-z0-9.-]+\.[a-z]{2,})\b/gi},
 {name:'ipv4_non_loopback',re:/\b(?!127\.0\.0\.1\b)(?!0\.0\.0\.0\b)(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g},
 {name:'infra_host_port',re:/\b(?:quantum\.octenium\.net|[a-z0-9-]+\.octenium\.net):\d{2,5}\b/gi}
];

const TABLE_SECRET_KEY_RE=/\b(?:mot\s+de\s+passe|password|passwd|mdp|token|secret|clé\s+api|api[_ ]?key|access[_ ]?token|smtp_?pass|db_?pass|root\s+pass|ssh\s+pass|pin|code\s+secret)\b/i;

function redactTableRows(text){
 let count=0;
 const out=text.split('\n').map(line=>{
  if(!line.trim().startsWith('|')||!line.includes('|')||/^\|\s*[-:|\s]+\|$/.test(line.trim()))return line;
  const cells=line.split('|');
  if(cells.length<4||!TABLE_SECRET_KEY_RE.test(cells[1]||''))return line;
  let changed=false;
  for(let i=2;i<cells.length-1;i++){
   const t=cells[i].trim();
   if(!t||t==='-'||t==='N/A'||t.includes('[REDACTED_'))continue;
   cells[i]=' `[REDACTED_CREDENTIAL]` ';changed=true;count++;
  }
  return changed?cells.join('|'):line;
 });
 return {text:out.join('\n'),count};
}

// Pure sanitization projection (R17 rules). Never mutates any source file.
export function projectSanitizedNote(rawText,{redactInfrastructure=true}={}){
 if(typeof rawText!=='string'||rawText.includes('\0'))throw Error('Invalid note text');
 let text=rawText,hardCount=0,infraCount=0;
 const redactionTypes={};
 for(const rule of HARD_RULES){
  text=text.replace(rule.re,(...args)=>{
   if(rule.name==='inline_password_label'&&args[2].startsWith('[REDACTED_'))return args[0];
   if(rule.name==='env_secret_assignment'&&args[2].trim().startsWith('[REDACTED_'))return args[0];
   hardCount++;redactionTypes[rule.name]=(redactionTypes[rule.name]||0)+1;
   if(rule.name==='env_secret_assignment')return `${args[1]}[REDACTED_SECRET]`;
   if(['inline_password_label','url_with_creds','sshpass_cmd','mysql_pass_flag'].includes(rule.name))return `${args[1]}[REDACTED_SECRET]${args[3]}`;
   return '[REDACTED_SECRET]';
  });
 }
 const tbl=redactTableRows(text);
 text=tbl.text;
 if(tbl.count>0)redactionTypes.table_credential_cell=tbl.count;
 for(const rule of (redactInfrastructure?INFRA_RULES:[])){
  text=text.replace(rule.re,()=>{
   infraCount++;redactionTypes[rule.name]=(redactionTypes[rule.name]||0)+1;
   return rule.name==='ipv4_non_loopback'?'[REDACTED_IP]':'[REDACTED_ENDPOINT]';
  });
 }
 const buf=Buffer.from(text,'utf8');
 if(buf.length>MAX_NOTE_BYTES)throw Error('Projected note exceeds 512 KiB');
 scan(text);
 const reviewFlags={
  email_mentions:(text.match(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g)||[]).length,
  local_path_mentions:(text.match(/[A-Za-z]:\\Users\\[^\s`'"|)\]>]+|\/home\/[a-z0-9_-]+(?:\/[^\s`'"|)\]>]*)?/g)||[]).length,
  table_infra_mentions:(text.match(/\|\s*[^|\n]*(?:login|identifiant|hôte|serveur|cpanel|vps|ssh|smtp|ftp|base\s+de\s+données|bdd)[^|\n]*\|/gi)||[]).length
 };
 return {
  content:text,
  bytes:buf.length,
  sha256:hash(buf),
  git_blob_sha1:gitBlobSha1(buf),
  redactions:{total:hardCount+tbl.count+infraCount,hard:hardCount,table:tbl.count,infra:infraCount,by_rule:redactionTypes},
  reviewFlags
 };
}

export function validVaultRelPath(p){
 return typeof p==='string'&&p.length<=512&&p.normalize('NFC')===p&&p.endsWith('.md')&&!/[\x00-\x1f\x7f\\:%?#]/.test(p)&&p.split('/').every(s=>s.length&&s.length<=180&&!s.startsWith('.')&&!s.endsWith('.')&&!s.endsWith(' ')&&!/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s));
}

// Pure 3-state outbound planner. Never deduces remote deletion from local absence.
export function planVaultNote({path:p,approvedBaseSha=null,originalBaseSha=null,localOriginalSha=null,localProjectedSha=null,remoteApprovedSha=null,isGovernance=GOVERNANCE_PATHS.has(p),reviewFlags=null}){
 const validOpt=v=>v===null||(typeof v==='string'&&hex64.test(v));
 if(!validVaultRelPath(p)||![approvedBaseSha,originalBaseSha,localOriginalSha,localProjectedSha,remoteApprovedSha].every(validOpt))throw Error('Invalid sync record');
 if(approvedBaseSha!==null&&remoteApprovedSha!==approvedBaseSha){
  return {path:p,action:'remote_diverged_conflict',publish:false,reason:'Remote approved revision differs from local baseline'};
 }
 if(approvedBaseSha===null&&remoteApprovedSha!==null){
  return {path:p,action:localProjectedSha===null?'remote_only_signal_only':'remote_diverged_conflict',publish:false,reason:'Note exists remotely without local baseline'};
 }
 if(approvedBaseSha!==null&&localProjectedSha===null){
  // Never deduce a remote deletion from a local absence: signal only.
  return {path:p,action:'local_missing_signal_only',publish:false,reason:'Local file absent; remote deletion never inferred automatically'};
 }
 if(approvedBaseSha!==null&&localProjectedSha===approvedBaseSha){
  if(originalBaseSha!==null&&localOriginalSha!==null&&localOriginalSha!==originalBaseSha){
   return {path:p,action:'secret_only_no_publish',publish:false,reason:'Original changed locally but sanitized projection is identical'};
  }
  return {path:p,action:'unchanged',publish:false};
 }
 if(approvedBaseSha===null&&localProjectedSha!==null){
  return {path:p,action:isGovernance?'governance_review_required':'new_note_proposed',publish:true,reviewRequired:Boolean(isGovernance||reviewFlags&&(reviewFlags.email_mentions||reviewFlags.local_path_mentions||reviewFlags.table_infra_mentions))};
 }
 return {path:p,action:isGovernance?'governance_review_required':'update_proposed',publish:true,reviewRequired:Boolean(isGovernance||reviewFlags&&(reviewFlags.email_mentions||reviewFlags.local_path_mentions||reviewFlags.table_infra_mentions))};
}

// Read-only TOCTOU-hardened source file reader (O_RDONLY | O_NOFOLLOW, no symlinks/hardlinks).
export async function safeReadSourceFile(sourceRoot,relPath,limit=MAX_NOTE_BYTES){
 const rootReal=await fs.realpath(sourceRoot);
 const parts=relPath.split('/');
 let cur=rootReal;
 for(let i=0;i<parts.length-1;i++){
  cur=path.join(cur,parts[i]);
  const st=await fs.lstat(cur);
  if(st.isSymbolicLink()||!st.isDirectory())throw Object.assign(Error('Unsafe source directory'),{code:'UNSAFE_SOURCE'});
 }
 const target=path.join(cur,parts[parts.length-1]);
 const stBefore=await fs.lstat(target);
 if(stBefore.isSymbolicLink()||!stBefore.isFile()||stBefore.nlink!==1)throw Object.assign(Error('Unsafe source file'),{code:'UNSAFE_SOURCE'});
 if(stBefore.size>limit)throw Object.assign(Error('Source file exceeds limit'),{code:'OVERSIZED'});
 const fh=await fs.open(target,constants.O_RDONLY|(constants.O_NOFOLLOW||0));
 try{
  const stOpen=await fh.stat();
  if(!stOpen.isFile()||stOpen.nlink!==1||stOpen.size!==stBefore.size||stOpen.ino!==stBefore.ino||stOpen.mtimeMs!==stBefore.mtimeMs){
   throw Object.assign(Error('Source file modified during read'),{code:'MODIFIED_DURING_READ'});
  }
  const buf=Buffer.alloc(limit+1);
  let n=0;
  while(n<buf.length){
   const r=await fh.read(buf,n,buf.length-n,null);
   if(!r.bytesRead)break;
   n+=r.bytesRead;
  }
  if(n>limit)throw Object.assign(Error('Source file exceeds limit'),{code:'OVERSIZED'});
  const stAfter=await fh.stat();
  if(stAfter.size!==stOpen.size||stAfter.mtimeMs!==stOpen.mtimeMs||stAfter.ino!==stOpen.ino||n!==stAfter.size){
   throw Object.assign(Error('Source file modified during read'),{code:'MODIFIED_DURING_READ'});
  }
  const raw=buf.subarray(0,n);
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(raw);
  if(text.includes('\0'))throw Object.assign(Error('NUL byte in note'),{code:'INVALID_UTF8'});
  return {raw,text,bytes:raw.length,sha256:hash(raw),mtimeMs:stAfter.mtimeMs};
 }finally{
  await fh.close();
 }
}

function containsPath(root,candidate){
 const rel=path.relative(root,candidate);
 return rel===''||(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep));
}

function unsafeStaging(){
 return Object.assign(Error('Unsafe staging directory or alias'),{code:'UNSAFE_STAGING'});
}

function sameIdentity(first,second){
 return first.dev===second.dev&&first.ino===second.ino;
}

function stagingAccess(stagingRoot,sourceRoot){
 const root=path.resolve(stagingRoot);
 if(sourceRoot&&(containsPath(sourceRoot,root)||containsPath(root,sourceRoot))){
  throw Error('Staging directory must be outside original vault');
 }
 const known=new Map();
 async function inspect(directory,allowMissing){
  const volume=path.parse(directory).root;
  const parts=directory.slice(volume.length).split(path.sep).filter(Boolean);
  if(process.platform==='win32'&&(!/^[a-z]:\\$/i.test(volume)||parts.some(p=>/[\x00-\x1f<>:"|?*]|[. ]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(p)))){
   throw unsafeStaging();
  }
  const missing=[];
  let current=volume;
  for(const part of ['',...parts]){
   if(part)current=path.join(current,part);
   const previous=known.get(current);
   let entry;
   try{entry=await fs.lstat(current,{bigint:true});}
   catch(e){
    if(e.code!=='ENOENT')throw e;
    if(!allowMissing||previous||!part)throw unsafeStaging();
    missing.push(current);
    continue;
   }
   if(missing.length||entry.isSymbolicLink()||!entry.isDirectory()||entry.ino===0n)throw unsafeStaging();
   const resolved=await fs.realpath(current);
   if(path.relative(current,resolved)!==''||previous&&!sameIdentity(entry,previous))throw unsafeStaging();
   const confirmed=await fs.lstat(current,{bigint:true});
   if(confirmed.isSymbolicLink()||!confirmed.isDirectory()||!sameIdentity(entry,confirmed))throw unsafeStaging();
   known.set(current,confirmed);
  }
  return missing;
 }
 async function check(directory,create=false){
  if(!containsPath(root,directory))throw unsafeStaging();
  const missing=await inspect(directory,create);
  for(const entry of missing){
   await inspect(path.dirname(entry),false);
   await fs.mkdir(entry,{mode:0o700});
   await inspect(entry,false);
  }
 }
 return {root,check};
}

async function unlinkStagingFile(staging,target,owned){
 await staging.check(path.dirname(target));
 const current=await fs.lstat(target,{bigint:true});
 if(!current.isFile()||current.nlink!==1n||!sameIdentity(owned,current))throw unsafeStaging();
 await fs.unlink(target);
}

async function stagingOutput(target){
 let current;
 try{current=await fs.lstat(target,{bigint:true});}
 catch(e){if(e.code==='ENOENT')return null;throw e;}
 if(!current.isFile()||current.isSymbolicLink()||current.nlink!==1n||current.ino===0n)throw unsafeStaging();
 return current;
}

async function writeAtomic(staging,targetPath,content){
 const dir=path.dirname(targetPath);
 await staging.check(dir,true);
 const before=await stagingOutput(targetPath);
 await staging.check(dir);
 const tmp=path.join(dir,'.'+randomUUID()+'.tmp');
 const fh=await fs.open(tmp,'wx',0o600);
 let owned;
 try{
  try{
   owned=await fh.stat({bigint:true});
   await staging.check(dir);
   await fh.writeFile(content,'utf8');
   await fh.sync();
  }finally{await fh.close();}
  await staging.check(dir);
  const current=await fs.lstat(tmp,{bigint:true});
  if(!current.isFile()||current.nlink!==1n||!sameIdentity(owned,current))throw unsafeStaging();
  const after=await stagingOutput(targetPath);
  if((before===null)!==(after===null)||before&&!sameIdentity(before,after))throw unsafeStaging();
  await fs.rename(tmp,targetPath);
 }catch(e){
  if(owned)await unlinkStagingFile(staging,tmp,owned).catch(()=>{});
  throw e;
 }
}

export async function withStagingLock(stagingRoot,fn,sourceRoot=null){
 const staging=stagingAccess(stagingRoot,sourceRoot);
 await staging.check(staging.root,true);
 const lockPath=path.join(staging.root,'.vault-sync.lock');
 let fh;
 try{
  fh=await fs.open(lockPath,'wx',0o600);
 }catch(e){
  if(e.code==='EEXIST')throw Object.assign(Error('Sync staging already locked by another process'),{code:'LOCKED'});
  throw e;
 }
 let owned;
 try{
   owned=await fh.stat({bigint:true});
   await staging.check(staging.root);
  await fh.writeFile(JSON.stringify({pid:process.pid,at:new Date().toISOString()}),'utf8');
  await fh.sync();
  await fh.close();
  fh=null;
   const result=await fn(staging);
   await staging.check(staging.root);
   return result;
 }finally{
  if(fh)await fh.close().catch(()=>{});
  if(owned)await unlinkStagingFile(staging,lockPath,owned).catch(()=>{});
 }
}

function classifyExclusion(rel,isSymlink,nlink,size){
 const parts=rel.split('/');
 const lower=rel.toLowerCase();
 const ext=path.extname(lower);
 if(isSymlink)return 'symlink_or_junction';
 if(nlink>1)return 'hardlink';
 if(parts.some(p=>p.startsWith('.')))return 'hidden_or_config';
 if(lower.includes('snapshot')||lower.includes('_audit')||lower.includes('audit_log')||lower.includes('backup')||lower.endsWith('.log'))return 'snapshots_or_logs';
 if(['.env','.pem','.key','.p12','.pfx'].includes(ext)||lower.includes('secret')||lower.includes('credential')||lower.includes('password')||lower.includes('connections'))return 'env_or_secrets_file';
 if(ext!=='.md')return 'non_markdown_or_binary';
 if(size>MAX_NOTE_BYTES)return 'oversized_gt_512kb';
 if(!validVaultRelPath(rel))return 'unsafe_or_non_nfc_path';
 return null;
}

// Local read-only selective sync dry-run. Never writes to sourceRoot, never pushes to Git.
export async function runVaultSyncDryRun({sourceRoot,stagingRoot,baseline,remoteManifest}){
 if(!remoteManifest||!hex40.test(remoteManifest.commit))throw Error('Approved remote manifest with exact commit required');
 const validatedRemote=approvedManifest(remoteManifest);
 if(!baseline||baseline.approved_commit!==validatedRemote.commit||!baseline.entries||typeof baseline.entries!=='object')throw Error('Baseline commit mismatch or invalid baseline');

 const srcReal=await fs.realpath(sourceRoot);

 return withStagingLock(stagingRoot,async staging=>{
  const excluded=[];
  const exclusionCounts={};
  const localCandidates=[];
  const seenLower=new Map();
  const collisions=[];

  async function walk(dir){
   const entries=await fs.readdir(dir,{withFileTypes:true});
   for(const ent of entries){
    const full=path.join(dir,ent.name);
    const rel=path.relative(srcReal,full).replace(/\\/g,'/');
    const st=await fs.lstat(full);
    if(st.isSymbolicLink()){
     exclusionCounts.symlink_or_junction=(exclusionCounts.symlink_or_junction||0)+1;
     excluded.push({path:rel,reason:'symlink_or_junction'});
     continue;
    }
    if(st.isDirectory()){
     if(ent.name.startsWith('.')){
      exclusionCounts.hidden_or_config=(exclusionCounts.hidden_or_config||0)+1;
      excluded.push({path:rel+'/',reason:'hidden_or_config'});
      continue;
     }
     await walk(full);
     continue;
    }
    if(!st.isFile())continue;
    const reason=classifyExclusion(rel,false,st.nlink,st.size);
    if(reason){
     exclusionCounts[reason]=(exclusionCounts[reason]||0)+1;
     excluded.push({path:rel,reason,size:st.size});
     continue;
    }
    const fold=rel.toLowerCase();
    if(seenLower.has(fold)){
     collisions.push({path:rel,collides_with:seenLower.get(fold)});
     continue;
    }
    seenLower.set(fold,rel);
    localCandidates.push(rel);
   }
  }
  await walk(srcReal);

  const localMap=new Map();
  const blocked=[];
  for(const rel of localCandidates){
   try{
    const readRes=await safeReadSourceFile(srcReal,rel,MAX_NOTE_BYTES);
    const proj=projectSanitizedNote(readRes.text);
    localMap.set(rel,{originalSha:readRes.sha256,originalBytes:readRes.bytes,proj});
   }catch(e){
    blocked.push({path:rel,code:e.code||'BLOCKED',error:e.message});
   }
  }

  const allPaths=new Set([
   ...Object.keys(baseline.entries),
   ...validatedRemote.notes.keys(),
   ...localMap.keys()
  ]);

  const actions=[];
  const counts={};
  let stagedProposals=0;

  for(const p of [...allPaths].sort()){
   const baseEntry=baseline.entries[p]||null;
   const remoteEntry=validatedRemote.notes.get(p)||null;
   const localEntry=localMap.get(p)||null;
   const plan=planVaultNote({
    path:p,
    approvedBaseSha:baseEntry?.sanitized_sha256??null,
    originalBaseSha:baseEntry?.original_sha256??null,
    localOriginalSha:localEntry?.originalSha??null,
    localProjectedSha:localEntry?.proj.sha256??null,
    remoteApprovedSha:remoteEntry?.sha256??null,
    reviewFlags:localEntry?.proj.reviewFlags??null
   });
   counts[plan.action]=(counts[plan.action]||0)+1;
   if(plan.publish&&localEntry){
    const propPath=path.join(staging.root,'proposals',...p.split('/'));
    await writeAtomic(staging,propPath,localEntry.proj.content);
    stagedProposals++;
   }
   actions.push({
    ...plan,
    projected_bytes:localEntry?.proj.bytes??null,
    projected_sha256:localEntry?.proj.sha256??null,
    redaction_count:localEntry?.proj.redactions.total??0
   });
  }

  const summary={
   generated_at:new Date().toISOString(),
   approved_commit:validatedRemote.commit,
   mode:'dry-run-readonly',
   local_candidates_scanned:localCandidates.length,
   excluded_count:excluded.length,
   exclusion_counts:exclusionCounts,
   case_collisions_count:collisions.length,
   blocked_count:blocked.length,
   staged_proposals_count:stagedProposals,
   action_counts:counts
  };
  await writeAtomic(staging,path.join(staging.root,'plan.json'),JSON.stringify({summary,actions,collisions,blocked},null,2));
  return {summary,actions,collisions,blocked};
 },srcReal);
}

// Reads only the explicit migration list. The remote root is a separate export,
// and an approved manifest pins its bytes to a reviewed revision.
export async function stageApprovedVaultSync({sourceRoot,remoteRoot,stagingRoot,baseline,remoteManifest,paths}){
 const remote=approvedManifest(remoteManifest);
 if(!baseline||!hex40.test(baseline.approved_commit)||!baseline.entries||typeof baseline.entries!=='object'
   ||Array.isArray(baseline.entries)||!Array.isArray(paths)||!paths.length||paths.length>100){
  throw Error('Explicit common baseline and bounded path list required');
 }
 const folded=new Set();
 for(const p of paths){
  if(!validVaultRelPath(p)||classifyExclusion(p,false,1,0)||folded.has(p.toLowerCase()))throw Error('Unsafe or duplicate migration path');
  folded.add(p.toLowerCase());
 }
 const original=await fs.realpath(sourceRoot);
 const remoteExport=await fs.realpath(remoteRoot);
 const overlaps=(a,b)=>containsPath(a,b)||containsPath(b,a);
 const output=path.resolve(stagingRoot);
 if(overlaps(original,remoteExport)||overlaps(remoteExport,output))throw unsafeStaging();
 await stagingAccess(remoteExport,null).check(remoteExport);

 function reviewRequired(projection){
  return projection.redactions.total>0||Object.values(projection.reviewFlags).some(count=>count>0);
 }
 async function optionalRead(root,p){
  try{return await safeReadSourceFile(root,p);}
  catch(error){if(error.code==='ENOENT')return null;throw error;}
 }

 return withStagingLock(output,async staging=>{
  const actions=[];
  const proposals=[];
  const counts={};
  for(const p of [...paths].sort()){
   const base=Object.hasOwn(baseline.entries,p)?baseline.entries[p]:null;
   if(base!==null&&(!hex64.test(base?.sanitized_sha256)||!hex64.test(base?.original_sha256)))throw Error('Invalid note baseline');
   const manifestNote=remote.notes.get(p)??null;
   let action;
   let local,projected,remoteNote;
   try{
    local=await optionalRead(original,p);
    projected=local?projectSanitizedNote(local.text):null;
    if(manifestNote){
     remoteNote=await safeReadSourceFile(remoteExport,p);
     if(remoteNote.sha256!==manifestNote.sha256||remoteNote.bytes!==manifestNote.bytes){
      action='remote_integrity_blocked';
     }else if(reviewRequired(projectSanitizedNote(remoteNote.text))){
      action='remote_review_required';
     }
    }
   }catch{
    action='source_review_required';
   }
   if(!action){
    const baseHash=base?.sanitized_sha256??null;
    const localHash=projected?.sha256??null;
    const remoteHash=manifestNote?.sha256??null;
    if(baseHash&&(!localHash||!remoteHash))action='missing_signal_only';
    else if(localHash===remoteHash)action=local&&base?.original_sha256!==local.sha256&&localHash===baseHash?'local_only_no_publish':'unchanged';
    else if(GOVERNANCE_PATHS.has(p))action='governance_review_required';
    else if(localHash!==baseHash&&remoteHash!==baseHash)action='conflict';
    else if(remoteHash!==baseHash)action='inbound_proposed';
    else if(reviewRequired(projected))action='local_review_required';
    else action='outbound_proposed';
   }
   counts[action]=(counts[action]??0)+1;
   actions.push({path:p,action,base_sha256:base?.sanitized_sha256??null,original_sha256:local?.sha256??null,
    projected_sha256:projected?.sha256??null,remote_sha256:manifestNote?.sha256??null});
   if(action==='inbound_proposed')proposals.push({path:p,direction:'inbound',content:remoteNote.text});
   if(action==='outbound_proposed')proposals.push({path:p,direction:'outbound',content:projected.content});
  }
  const payload={baseline_commit:baseline.approved_commit,approved_commit:remote.commit,actions,proposals};
  const serialized=JSON.stringify(payload,null,2)+'\n';
  const id=hash(Buffer.from(serialized));
  const target=path.join(staging.root,'sync-'+id+'.json');
  const previous=await stagingOutput(target);
  if(previous){
   const prior=await safeReadSourceFile(staging.root,path.basename(target),Buffer.byteLength(serialized));
   if(!prior.raw.equals(Buffer.from(serialized)))throw unsafeStaging();
  }else await writeAtomic(staging,target,serialized);
  return {id,approved_commit:remote.commit,counts,proposal_count:proposals.length};
 },original);
}
