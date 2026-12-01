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

