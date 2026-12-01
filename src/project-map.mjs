import {scan} from './memory.mjs';
import {problem} from './operation-journal.mjs';

export const MAX_PROJECT_MAP_BYTES=8192;
export const MAX_PROJECTS=50;

const sha40=/^[a-f0-9]{40}$/;
const idRe=/^[a-z0-9][a-z0-9_-]{1,48}$/;
const repoRe=/^[A-Za-z0-9_.-]{1,64}\/[A-Za-z0-9_.-]{1,100}$/;
const absPathRe=/[A-Za-z]:\\|\/home\/[a-z0-9_-]+\/|\/Users\/[A-Za-z0-9_-]+\//;
const validStatuses=new Set(['active','paused','archived','unknown']);
// The official documentation of the installed version is the only system project.
export const SYSTEM_PROJECT_ID='nomade-guide';
export const SYSTEM_PATH_PREFIX='00_NOMADE/';

// Validates a compact, versioned project orientation map against the exact
// approved manifest commit and note allowlist. Rejects secrets, absolute local
// paths, unknown note references, stale commits, and oversized payloads.
export function validateProjectMap(map,approvedNotesMap,expectedCommit){
 if(!map||typeof map!=='object'||Array.isArray(map))throw Error('Invalid project map');
 if(map.schema_version!==1||!sha40.test(map.approved_commit)||!Array.isArray(map.projects)||map.projects.length>MAX_PROJECTS){
  throw Error('Invalid project map structure');
 }
 if(expectedCommit&&map.approved_commit!==expectedCommit){
  throw problem(409,'Project map stale for approved commit');
 }
 const seenIds=new Set();
 const cleaned=[];
 for(const p of map.projects){
  if(!p||typeof p!=='object'||Array.isArray(p))throw Error('Invalid project entry');
  if(!idRe.test(p.id)||seenIds.has(p.id))throw Error('Invalid or duplicate project id');
  seenIds.add(p.id);
  if(typeof p.name!=='string'||!p.name.trim()||p.name.length>80)throw Error('Invalid project name');
  const aliases=p.aliases===undefined?[]:p.aliases;
  if(!Array.isArray(aliases)||aliases.length>8||aliases.some(a=>typeof a!=='string'||!a.trim()||a.length>40))throw Error('Invalid project aliases');
  const status=p.status??'unknown';
  if(!validStatuses.has(status))throw Error('Invalid project status');
  const repo=p.repo??null;
  if(repo!==null&&(typeof repo!=='string'||!repoRe.test(repo)))throw Error('Invalid project repo');
  const notes=p.notes===undefined?[]:p.notes;
  if(!Array.isArray(notes)||notes.length>6||notes.some(n=>typeof n!=='string'||!approvedNotesMap.has(n)))throw Error('Project references unapproved note');
  const kind=p.kind??'user';
  if(kind!=='user'&&kind!=='system')throw Error('Invalid project kind');
  if((kind==='system')!==(p.id===SYSTEM_PROJECT_ID))throw Error('Reserved system project');
  if(kind==='user'&&notes.some(n=>n.startsWith(SYSTEM_PATH_PREFIX)))throw Error('User project references a system note');
  const relay_project=p.relay_project??null;
  if(relay_project!==null&&(typeof relay_project!=='string'||!relay_project.trim()||relay_project.length>64))throw Error('Invalid relay_project');
  cleaned.push(Object.freeze({
   id:p.id,
   name:p.name.trim(),
   aliases:Object.freeze(aliases.map(a=>a.trim())),
   status,
   repo,
   notes:Object.freeze([...notes]),
   relay_project,
   ...(kind==='system'?{kind}:{})
  }));
 }
 const normalized={
  schema_version:1,
  approved_commit:map.approved_commit,
  projects:Object.freeze(cleaned)
 };
 const serialized=JSON.stringify(normalized);
 const bytes=Buffer.byteLength(serialized,'utf8');
 if(bytes>MAX_PROJECT_MAP_BYTES)throw Error('Project map exceeds 8 KiB budget');
 if(absPathRe.test(serialized))throw Error('Absolute local path forbidden in project map');
 scan(serialized);
 return Object.freeze({...normalized,bytes});
}
