// Each statement is short and independently committed. Never hold a DB
// transaction while calling GitHub. One journal is dedicated to one repository/ref.
const sha=/^[a-f0-9]{40}$/;
const key=/^[A-Za-z0-9_-]{8,128}$/;
const actorId=/^[A-Za-z0-9_-]{1,64}$/;
export function problem(status,message){return Object.assign(new Error(message),{status});}
function valid(actor,id){if(typeof actor!=='string'||!actorId.test(actor)||typeof id!=='string'||!key.test(id))throw problem(400,'Invalid operation identity');}
export class OperationJournal{
 constructor(pool){this.pool=pool;}
 async get(actor,id){valid(actor,id);const rows=await this.pool.query('SELECT fingerprint,base_sha,candidate_sha,state FROM aimh_operations WHERE actor=? AND idem_key=?',[actor,id]);return rows[0]||null;}
 async reserve(actor,id,fingerprint,base){
  valid(actor,id);if(!/^[a-f0-9]{64}$/.test(fingerprint)||!sha.test(base))throw problem(400,'Invalid operation version');
  let created=false;
  try{await this.pool.query('INSERT INTO aimh_operations(actor,idem_key,fingerprint,base_sha) VALUES (?,?,?,?)',[actor,id,fingerprint,base]);created=true;}
  catch(e){if(e.code!=='ER_DUP_ENTRY')throw e;}
  const row=await this.get(actor,id);if(!row)throw problem(503,'Journal unavailable');
  if(row.fingerprint!==fingerprint||row.base_sha!==base)throw problem(409,'Idempotency key reused');
  return {created,row};
 }
 async candidate(actor,id,value){valid(actor,id);if(!sha.test(value))throw problem(400,'Invalid candidate');
  const r=await this.pool.query("UPDATE aimh_operations SET candidate_sha=?,state='unknown' WHERE actor=? AND idem_key=? AND state='pending' AND candidate_sha IS NULL",[value,actor,id]);
  if(r.affectedRows!==1)throw problem(409,'Operation already claimed');
 }
 async finish(actor,id,value,state){
  valid(actor,id);if(!sha.test(value)||!['applied','conflict'].includes(state))throw problem(400,'Invalid transition');
  const r=await this.pool.query("UPDATE aimh_operations SET state=? WHERE actor=? AND idem_key=? AND candidate_sha=? AND state='unknown'",[state,actor,id,value]);
  if(r.affectedRows!==1){const row=await this.get(actor,id);if(row?.candidate_sha!==value||row.state!==state)throw problem(409,'Operation transition rejected');}
 }
}
