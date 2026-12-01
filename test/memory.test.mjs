import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { Memory } from '../src/memory.mjs';
function verifyCore(hash){const m=new Memory(hash),r={id:"reader",scopes:["read"]},w={id:"writer",scopes:["read","write","handoff"]};const p="02_Projets/Demo.md";let n=0;function check(v){if(!v)throw Error("Assertion failed");n++}function rejects(fn,status){let ok=false;try{fn()}catch(e){ok=e.status===status}check(ok)}
 const first=m.call(r,"obsidian_read_note",{path:p});check(first.content.includes("Synthetic"));
 rejects(()=>m.call(r,"obsidian_write_note",{path:p,content:"new",expected_sha256:first.sha256,idempotency_key:"operation1"}),403);
 rejects(()=>m.call(w,"obsidian_read_note",{path:"../secret.env"}),404);
 rejects(()=>m.call(w,"obsidian_write_note",{path:"00_Index/Memoire_Agent.md",content:"new",expected_sha256:first.sha256,idempotency_key:"operation2"}),403);
 rejects(()=>m.call(w,"obsidian_write_note",{path:p,content:"password=example-secret",expected_sha256:first.sha256,idempotency_key:"operation3"}),422);
 rejects(()=>m.call(w,"obsidian_write_note",{path:p,content:"npm_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",expected_sha256:first.sha256,idempotency_key:"operation3b"}),422);
 rejects(()=>m.call(w,"obsidian_write_note",{path:p,content:"sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",expected_sha256:first.sha256,idempotency_key:"operation3c"}),422);
 rejects(()=>m.call(w,"obsidian_write_note",{path:p,content:"x",expected_sha256:first.sha256,expected_revision:"invalid",idempotency_key:"operation3d"}),400);
 check(m.call(r,"obsidian_read_note",{path:p}).sha256===first.sha256);
 const a={path:p,content:"\nDemo update",expected_sha256:first.sha256,idempotency_key:"operation4"};const written=m.call(w,"obsidian_append_note",a);check(written.sha256!==first.sha256);
 check(m.call(w,"obsidian_append_note",a).sha256===written.sha256);
 rejects(()=>m.call(w,"obsidian_append_note",{...a,content:"different"}),409);
 rejects(()=>m.call(w,"obsidian_append_note",{...a,idempotency_key:"operation5"}),409);
 const h={project:"Demo",summary:"Synthetic handoff",idempotency_key:"operation6"};const handoff=m.call(w,"obsidian_record_handoff",h);check(m.call(w,"obsidian_record_handoff",h).id===handoff.id);check(m.handoffs.length===1);
 check(m.call(r,"obsidian_search_vault",{query:"demo update"}).matches[0].path===p);
 rejects(()=>m.call(r,"obsidian_search_vault",{query:""}),400);
 rejects(()=>m.call(w,"toString",{}),404);
 rejects(()=>m.call(w,"obsidian_read_note",{path:p,unexpected:"x"}),400);
 check(m.audit.length===2);
 return n;
}
test('core authorization, paths, scan, conflicts, retries and search',()=>{const n=verifyCore(s=>createHash('sha256').update(s).digest('hex'));if(n!==20)throw Error('Unexpected assertion count');});
