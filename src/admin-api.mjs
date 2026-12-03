import {readAdminStatus} from './admin-status.mjs';
import {validateProjectMap} from './project-map.mjs';
import {problem} from './operation-journal.mjs';
import {identityLabel,SCOPE_LABELS} from './identity-registry.mjs';
import {createSystemMonitor} from './system-metrics.mjs';
import {installedCommunityRelease} from './community-updates.mjs';
import {memoryProjects} from './home-agent-memory.mjs';

// Owner-only, read-mostly administration API consumed by the NOMADE web UI.
// It is a separate surface from the agent MCP gateways: it is reached only
// through an authenticated owner session (see local-admin-console.mjs), never
// through an OAuth token, and it never returns secrets, token material,
// ciphertext, idempotency keys, fingerprints or free-form journal payloads.
// Documents come exclusively from the approved vault reader, which already
// restricts paths to the approved manifest and scans content for secrets.

export const OWNER_PROPOSER_ID='owner-ui-proposer';
const slugRe=/^[a-z0-9][a-z0-9_-]{7,100}$/;
const keyRe=/^[A-Za-z0-9_-]{8,128}$/;
const shaRe=/^[a-f0-9]{40}$/;
const MAX_ACTIVITY=50;

const iso=v=>{const d=v instanceof Date?v:new Date(v);return Number.isNaN(d.getTime())?null:d.toISOString();};
const clip=(v,n)=>String(v??'').slice(0,n);
const bad=code=>{throw problem(400,code);};

// `reader`, `projectMap` and `proposals` may be values or zero-argument
// functions. Functions are called on EVERY request so the API always reflects
// the documentary generation currently served (NOMADE Home swaps generations
// without restarting). `proposalsPolicy` explains why writing is unavailable
// when `proposals` is null (e.g. Home: deposits need an agent OAuth grant).
export function makeAdminApi({pool,reader:readerSrc=null,projectMap:mapSrc=null,proposals:propSrc=null,proposalsPolicy='proposals_not_enabled',generation=null,clients=[],environment='local-test',system:systemSrc=null,clock=()=>Date.now(),publicOrigin=null,grantStatus=null,grantRevoke=null,agentMemory=null}){
 if(typeof pool?.query!=='function')throw Error('Explicit pool required');
 const agentRows=clients.map(c=>{
  const known=identityLabel(c.agentId),label=known?.label??clip(c.agentId,64),role=known?.role??'Client pré-enregistré';
  const url=c.redirectUri?(()=>{try{const u=new URL(c.redirectUri);return u.host;}catch{return null;}})():null;
  const isPropose=Array.isArray(c.scopes)&&c.scopes.includes('mcp:propose')&&!c.scopes.includes('mcp:read');
  const mcpUrl=publicOrigin?`${publicOrigin}${isPropose?'/vault/propose/mcp':'/vault/mcp'}`:null;
  const chatgpt=c.clientId==='nomade-home-chatgpt'||c.clientId==='nomade-home-chatgpt-memory';
  return Object.freeze({client_id:clip(c.clientId,64),agent_id:clip(c.agentId,64),label,role:c.clientId.endsWith('-memory')?'Mémoire commune':role,scopes:Object.freeze([...(c.scopes??[])].map(s=>Object.freeze({scope:s,label:SCOPE_LABELS[s]??'Permission inconnue'}))),callback_host:url,...(chatgpt?{callback_url:c.redirectUri??null}:{}),mcp_url:mcpUrl,configured:true});
 });
 const unavailable=reason=>({available:false,reason});
 const val=v=>typeof v==='function'?v():v;
 const cur=()=>({reader:val(readerSrc),projectMap:val(mapSrc),proposals:val(propSrc)});
 const ready=r=>Boolean(r&&typeof r.list==='function');
 const genInfo=()=>{try{return generation?generation():null;}catch{return null;}};

 // NOMADE Home has a minimal schema (+ migration 005): the sandbox tables (agent tokens, CAS operations,
 // proposals journal, missions) do not exist there and are NEVER read. Only the OAuth store is counted;
 // every sandbox counter is reported as unavailable (null), never as zero.
 const home=environment==='home';
 const homeCounts=async()=>{
  let oauthRecords=null;
  try{const rows=await pool.query('SELECT COUNT(*) AS n FROM aimh_oidc_store WHERE expires_at IS NULL OR expires_at>UNIX_TIMESTAMP()');const n=Number(rows?.[0]?.n);if(rows?.length===1&&Number.isSafeInteger(n)&&n>=0)oauthRecords=n;}catch{oauthRecords=null;}
  let clientsWithGrants=null;
  try{
   if(grantStatus){
    const counts=await grantStatus(agentRows.map(agent=>agent.client_id));
    clientsWithGrants=[...counts.values()].filter(count=>count>0).length;
   }
  }catch{/* An unreadable grant store is not an empty one. */}
  return {activeAgents:null,pendingCas:null,appliedCas:null,oauthRecords,clientsWithGrants};
 };

 // ---- Host supervision (owner only, read-only). The monitor is created lazily on first use, so
 // nothing is sampled until the owner opens the console. `system` may inject a monitor (tests, fixtures).
 const withTimeout=(p,ms)=>Promise.race([p,new Promise((_,rej)=>setTimeout(()=>rej(Error('timeout')),ms).unref())]);
 let appRelease;
 let dbVersion=null,dbVersionAt=0;
 const versions=async()=>{
  if(Date.now()-dbVersionAt>600_000){
   dbVersionAt=Date.now();dbVersion=null;
   try{const r=await withTimeout(pool.query('SELECT VERSION() AS v'),2000);const v=r?.[0]?.v;if(typeof v==='string')dbVersion=clip(v,40);}catch{dbVersion=null;}
  }
  appRelease??=installedCommunityRelease();
  return {app:(await appRelease).version,database:dbVersion};
 };
 // Service states come from the application itself (no systemctl, no process listing, no network probe).
 const services=async()=>{
  const {reader,projectMap}=cur(),out=[{id:'app',label:'Application NOMADE',status:'ok',detail:'running'}];
  let db='ok';try{await withTimeout(pool.query('SELECT 1 AS ok'),2000);}catch{db='down';}
  out.push({id:'database',label:'Base de données',status:db,detail:db==='ok'?'reachable':'unreachable'});
  out.push({id:'vault',label:'Coffre documentaire',status:ready(reader)?'ok':'not_configured',detail:ready(reader)?'serving':'vault_not_configured'});
  out.push({id:'project-map',label:'Carte des projets',status:projectMap?(ready(reader)?'ok':'not_configured'):'not_configured',detail:projectMap?'configured':'project_map_not_configured'});
  return out;
 };
 let monitor=systemSrc;
 const getMonitor=()=>monitor??=createSystemMonitor({services,versions});

 async function safe(label,fn,sources){
  try{const rows=await fn();sources[label]='ok';return rows;}
  catch{sources[label]='unavailable';return [];}
 }

 return Object.freeze({
  async overview(){
   const {reader,proposals}=cur(),counts=home?await homeCounts():(await readAdminStatus(pool)).counts;
   return {
    environment,
    vault:ready(reader)?{available:true,commit_sha:reader.commit,notes:reader.list().notes.length,generation:genInfo()}:unavailable('vault_not_configured'),
    proposals:{writable:Boolean(proposals&&ready(reader)),reason:proposals?null:proposalsPolicy},
    counts,
    agents_configured:agentRows.length
   };
  },
  async projects(){
   const {reader,projectMap}=cur();
   if(!ready(reader)||!projectMap)return unavailable(ready(reader)?'project_map_not_configured':'vault_not_configured');
   let v;
   try{v=validateProjectMap(projectMap,reader.notes,reader.commit);}
   catch(e){return unavailable(e?.status===409?'project_map_stale':'project_map_invalid');}
   return {available:true,commit_sha:reader.commit,projects:v.projects.map(p=>({id:p.id,name:p.name,aliases:p.aliases,status:p.status,repo:p.repo,notes:p.notes,kind:p.kind??'user'})),user_projects:v.projects.filter(p=>(p.kind??'user')==='user').length};
  },
  async tree(){
   const {reader}=cur();
   if(!ready(reader))return unavailable('vault_not_configured');
   const idx=reader.list();
   return {available:true,commit_sha:idx.commit_sha,generation:genInfo(),notes:idx.notes.map(n=>({path:n.path,bytes:n.bytes,sha256:n.sha256}))};
  },
  async note({path,offset=0}={}){
   const {reader}=cur();
   if(!ready(reader))throw problem(404,'Vault not configured');
   if(typeof path!=='string'||path.length>512||!Number.isSafeInteger(offset)||offset<0)bad('Invalid request');
   const r=await reader.read(path,offset);
   // Every reader (GitHub-approved, Home local snapshot) answers {note:{...}}; refuse anything else.
   if(!r||typeof r!=='object'||!r.note||typeof r.note.content!=='string')throw problem(503,'Invalid reader answer');
   return {note:{path:r.note.path,content:r.note.content,sha256:r.note.sha256,commit_sha:r.note.commit_sha,bytes:r.note.bytes,offset:r.note.offset,next_offset:r.note.next_offset}};
  },
  async system(){
   try{return await getMonitor().read();}
   catch{return unavailable('system_metrics_unavailable');}
  },
  async agents(){
   let counts=null;
   try{if(home&&grantStatus)counts=await grantStatus(agentRows.map(a=>a.client_id));}catch{/* Unknown is not zero. */}
   const agents=agentRows.map(a=>({...a,active_grants:counts?.get(a.client_id)??null}));
   const memory_policy=agentMemory?{...await agentMemory.read(),projects:memoryProjects(cur().projectMap).map(({id,name})=>({id,name}))}:null;
   return {available:true,agents,memory_policy,mcp_url:home&&publicOrigin?publicOrigin+'/vault/mcp':null,grant_status_available:counts!==null,last_use_available:false,revocation_available:home&&typeof grantRevoke==='function'};
  },
  async updateAgentMemory(input){
   if(!home||!agentMemory)throw problem(404,'Assistant policy unavailable');
   return agentMemory.update(input,cur().projectMap);
  },
  async revokeAgent(input){
   if(!home||typeof grantRevoke!=='function')throw problem(404,'Grant management unavailable');
   if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).length!==1||typeof input.client_id!=='string'||!agentRows.some(a=>a.client_id===input.client_id))bad('Invalid request');
   return await grantRevoke(input.client_id);
  },
  async activity(){
   if(home)return {available:true,sources:{},items:[],reason:'home_activity_not_available'};
   const sources={},limit=MAX_ACTIVITY,items=[];
   (await safe('proposals',()=>pool.query('SELECT seq,author_agent,target_path,created_at FROM aimh_vault_proposals ORDER BY seq DESC LIMIT '+limit),sources)).forEach(r=>{
    items.push({source:'proposals',level:'info',title:'Brouillon déposé',detail:clip(r.author_agent,64)+' · '+clip(r.target_path,200),at:iso(r.created_at)});
   });
   (await safe('missions',()=>pool.query('SELECT e.event_id,e.actor_agent,e.action,e.created_at,m.title,m.recipient_agent FROM aimh_mission_events e JOIN aimh_missions m ON m.mission_id=e.mission_id ORDER BY e.event_id DESC LIMIT '+limit),sources)).forEach(r=>{
    const verb={create:'Mission créée',claim:'Mission prise en charge',complete:'Mission terminée',block:'Mission bloquée'}[r.action]??'Mission';
    items.push({source:'missions',level:r.action==='block'?'warn':'ok',title:verb,detail:clip(r.actor_agent,64)+' · '+clip(r.title,120),at:iso(r.created_at)});
   });
   (await safe('operations',()=>pool.query('SELECT actor,state,updated_at FROM aimh_cas_operations ORDER BY updated_at DESC LIMIT '+limit),sources)).forEach(r=>{
    items.push({source:'operations',level:r.state==='unknown'?'warn':'ok',title:r.state==='unknown'?'Opération à réconcilier':'Opération confirmée',detail:clip(r.actor,64),at:iso(r.updated_at)});
   });
   items.sort((a,b)=>(b.at??'').localeCompare(a.at??''));
   return {available:true,sources,items:items.slice(0,limit)};
  },
  async proposals(){
   if(home||!cur().proposals)return unavailable(proposalsPolicy);
   const sources={},rows=await safe('proposals',()=>pool.query('SELECT seq,proposal_id,author_agent,target_path,base_commit_sha,proposed_sha256,created_at FROM aimh_vault_proposals ORDER BY seq DESC LIMIT 50'),sources);
   if(sources.proposals!=='ok')return unavailable('journal_unavailable');
   return {available:true,proposals:rows.map(r=>({proposal_id:r.proposal_id,author:clip(r.author_agent,64),target_path:r.target_path,base_commit_sha:r.base_commit_sha,sha256:r.proposed_sha256,status:'draft',created_at:iso(r.created_at)}))};
  },
  // Publication goes through the existing proposal journal (create-only,
  // pinned approved base commit, idempotency key, secret scan). The UI has no
  // other write path.
  async propose(input){
   const {reader,proposals}=cur();
   if(!proposals||!ready(reader))throw problem(404,'Proposals not enabled');
   if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['slug','content','rationale','source_path','base_commit_sha','idempotency_key'].includes(k)))bad('Invalid request');
   const {slug,content,rationale,source_path:source,base_commit_sha:base,idempotency_key:key}=input;
   if(!slugRe.test(slug??'')||!keyRe.test(key??'')||!shaRe.test(base??'')||typeof content!=='string'||typeof rationale!=='string')bad('Invalid request');
   if(source!==undefined&&(typeof source!=='string'||!reader.notes.has(source)))bad('Invalid request');
   const why=(source?'Source : '+source+'. ':'')+rationale;
   const actor={id:OWNER_PROPOSER_ID,scopes:['propose']};
   const r=await proposals.call(actor,'vault_propose_note',{operation:'create',target_path:'01_Inbox/AI_Proposals/'+slug+'.md',base_commit_sha:base,proposed_content:content,rationale:why.slice(0,1000),idempotency_key:key});
   return {proposal:{proposal_id:r.proposal_id,target_path:r.target_path,base_commit_sha:r.base_commit_sha,sha256:r.proposed_sha256,status:'draft',created_at:iso(r.created_at)}};
  }
 });
}
