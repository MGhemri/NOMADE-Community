import {test} from 'node:test';
import assert from 'node:assert/strict';
import {validateProjectMap,MAX_PROJECT_MAP_BYTES} from '../src/project-map.mjs';
import {ApprovedVaultMemory} from '../src/approved-vault-memory.mjs';

const commit='a'.repeat(40);
const approvedNotes=new Map([
 ['00_Index/Memoire_Agent.md',{path:'00_Index/Memoire_Agent.md',bytes:100,sha256:'1'.repeat(64)}],
 ['02_Projets/Alpha.md',{path:'02_Projets/Alpha.md',bytes:200,sha256:'2'.repeat(64)}],
 ['02_Projets/Beta.md',{path:'02_Projets/Beta.md',bytes:300,sha256:'3'.repeat(64)}]
]);

const validMap={
 schema_version:1,
 approved_commit:commit,
 projects:[
  {id:'nomade',name:'NOMADE',aliases:['AI Memory Hub'],status:'active',repo:'example-owner/nomade',notes:[],relay_project:'NOMADE'},
  {id:'alpha',name:'Alpha Project',aliases:['Alpha'],status:'active',repo:'owner/alpha-repo',notes:['02_Projets/Alpha.md'],relay_project:'Alpha'},
  {id:'beta',name:'Beta Local',aliases:[],status:'unknown',repo:null,notes:['02_Projets/Beta.md'],relay_project:null}
 ]
};

test('validateProjectMap accepts valid compact map and rejects stale commit, unapproved notes, secrets, absolute paths and budget overflow',()=>{
 const v=validateProjectMap(validMap,approvedNotes,commit);
 assert.equal(v.schema_version,1);
 assert.equal(v.projects.length,3);
 assert.ok(v.bytes>0&&v.bytes<=MAX_PROJECT_MAP_BYTES);

 // Stale commit -> 409
 assert.throws(()=>validateProjectMap(validMap,approvedNotes,'b'.repeat(40)),{status:409});

 // Unapproved note reference rejected
 assert.throws(()=>validateProjectMap({...validMap,projects:[{...validMap.projects[0],notes:['02_Projets/Missing.md']}]},approvedNotes,commit),/unapproved note/);

 // Secret rejected
 assert.throws(()=>validateProjectMap({...validMap,projects:[{...validMap.projects[0],name:'ghp_'+'A'.repeat(36)}]},approvedNotes,commit),{status:422});

 // Absolute Windows / Linux path rejected
 assert.throws(()=>validateProjectMap({...validMap,projects:[{...validMap.projects[0],name:'C:\\Users\\demo\\proj'}]},approvedNotes,commit),/Absolute local path/);
 assert.throws(()=>validateProjectMap({...validMap,projects:[{...validMap.projects[0],name:'/home/user/proj'}]},approvedNotes,commit),/Absolute local path/);

 // Budget overflow (> 8 KiB) rejected
 const hugeProjects=Array.from({length:45},(_,i)=>({id:'proj-'+i,name:'N'.repeat(75),aliases:['A'.repeat(38),'B'.repeat(38),'C'.repeat(38)],status:'active',repo:'owner/repo-'+i,notes:['02_Projets/Alpha.md'],relay_project:'R'.repeat(60)}));
 assert.throws(()=>validateProjectMap({schema_version:1,approved_commit:commit,projects:hugeProjects},approvedNotes,commit),/exceeds 8 KiB/);
});

test('ApprovedVaultMemory supports backwards-compatible bootstrap and compact mode="project_map" with zero blob reads',async()=>{
 let readBlobCalls=0;
 const reader={
  commit,
  notes:approvedNotes,
  snapshot:async()=>({rootTree:'b'.repeat(40),entries:new Map()}),
  list:()=>({commit_sha:commit,notes:[...approvedNotes.values()]}),
  read:async()=>{readBlobCalls++;return {};},
  search:async()=>({matches:[]})
 };
 const mem=new ApprovedVaultMemory(reader,{projectMap:validMap});
 const hubActor={id:'chatgpt-hub-agent',scopes:['read','handoff']};
 const pureReader={id:'chatgpt-vault-reader',scopes:['read']};
 const proposer={id:'chatgpt-vault-proposer',scopes:['propose']};

 // Backwards-compatible default call (mode omitted)
 const full=await mem.call(pureReader,'vault_bootstrap_memory',{});
 assert.equal(full.governance_path,'00_Index/Memoire_Agent.md');
 assert.equal(full.notes.length,3);

 // Compact project_map mode returns orientation map with 0 blob reads
 const pm=await mem.call(hubActor,'vault_bootstrap_memory',{mode:'project_map'});
 assert.equal(pm.mode,'project_map');
 assert.equal(pm.commit_sha,commit);
 assert.equal(pm.projects.length,3);
 assert.ok(pm.bytes<1024);
 assert.equal(readBlobCalls,0);

 // Invalid mode -> 400; proposer without mcp:read -> 403; absent map -> 404
 await assert.rejects(mem.call(hubActor,'vault_bootstrap_memory',{mode:'invalid'}),{status:400});
 await assert.rejects(mem.call(proposer,'vault_bootstrap_memory',{mode:'project_map'}),{status:403});
 const memNoMap=new ApprovedVaultMemory(reader);
 await assert.rejects(memNoMap.call(hubActor,'vault_bootstrap_memory',{mode:'project_map'}),{status:404});
});
