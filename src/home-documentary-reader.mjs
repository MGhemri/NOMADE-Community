import {createHash} from 'node:crypto';
import {scan} from './memory.mjs';
import {problem} from './operation-journal.mjs';
export const MAX_NOTE_BYTES=512*1024;
export const MAX_APPROVED_NOTES=100;
export const MAX_APPROVED_BYTES=8*1024*1024;
export const MAX_PAGE_BYTES=16*1024;
const sha=/^[a-f0-9]{40}$/,hex=/^[a-f0-9]{64}$/;
const hash=(algorithm,b)=>createHash(algorithm).update(b).digest('hex');
function validPath(p){
 return typeof p==='string'&&p.length<=512&&p.normalize('NFC')===p&&p.endsWith('.md')&&!/[\x00-\x1f\x7f\\:%?#]/.test(p)&&p.split('/').every(s=>s.length&&s.length<=180&&!s.startsWith('.')&&!s.endsWith('.')&&!s.endsWith(' ')&&!/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s));
}
export function approvedManifest(manifest){
 if(!manifest||!sha.test(manifest.commit)||!Array.isArray(manifest.notes)||manifest.notes.length<1||manifest.notes.length>MAX_APPROVED_NOTES)throw Error('Explicit approved manifest required');
 const map=new Map(),fold=new Set();let total=0;
 for(const n of manifest.notes){
  if(!n||!validPath(n.path)||!hex.test(n.sha256)||!Number.isSafeInteger(n.bytes)||n.bytes<1||n.bytes>MAX_NOTE_BYTES||fold.has(n.path.toLowerCase()))throw Error('Invalid approved note');
  fold.add(n.path.toLowerCase());total+=n.bytes;
  if(total>MAX_APPROVED_BYTES)throw Error('Approved manifest too large');
  map.set(n.path,Object.freeze({path:n.path,sha256:n.sha256,bytes:n.bytes}));
 }
 return {commit:manifest.commit,notes:map};
}
export class ApprovedSnapshotReader{
 constructor(manifest){
  const m=approvedManifest(manifest);
  this.commit=m.commit;this.notes=m.notes;
 }
 async search(query,cursor=0){
  if(typeof query!=='string'||!query.trim()||query.length>200||query.includes('\0')||!Number.isSafeInteger(cursor)||cursor<0||cursor>=this.notes.size)throw problem(400,'Invalid query or cursor');
  const snapshot=await this.snapshot(),paths=[...this.notes.keys()],matches=[],q=query.toLowerCase(),end=Math.min(paths.length,cursor+3);
  for(const path of paths.slice(cursor,end)){const {full}=await this.readVerified(path,snapshot);if((path+'\n'+full).toLowerCase().includes(q))matches.push({path});}
  return {commit_sha:this.commit,matches,next_cursor:end===paths.length?null:end};
 }
 list(){return {commit_sha:this.commit,notes:[...this.notes.values()]};}
 async read(path,offset=0){
  if(!this.notes.has(path))throw problem(404,'Note unavailable');
  if(!Number.isSafeInteger(offset)||offset<0)throw problem(400,'Invalid page offset');
  const snapshot=await this.snapshot();
  const {raw,entry,n,provenance}=await this.readVerified(path,snapshot);
  if(offset>=raw.length||offset>0&&(raw[offset]&0xc0)===0x80)throw problem(400,'Invalid page offset');
  let end=Math.min(raw.length,offset+MAX_PAGE_BYTES);
  while(end<raw.length&&(raw[end]&0xc0)===0x80)end--;
  return {note:{path,content:raw.subarray(offset,end).toString('utf8'),sha256:n.sha256,blob_sha:entry.sha,commit_sha:this.commit,root_tree:snapshot.rootTree,bytes:raw.length,offset,next_offset:end===raw.length?null:end,page_sha256:hash('sha256',raw.subarray(offset,end)),...provenance}};
 }
}

