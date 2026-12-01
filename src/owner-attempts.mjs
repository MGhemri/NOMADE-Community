// Owner attempt limiter, one atomic row per scope. An attempt is reserved
// before any secret comparison (concurrent guesses stay bounded) and refunded
// only after a verified success, so legitimate sign-ins never lock the owner.
// Scopes are separate: exhausting the secret path does not block passkeys.
export const ATTEMPT_LIMITS=Object.freeze({admin:5,oauth:5,passkey:30});
const WINDOW=900;
export async function reserveOwnerAttempt(pool,now,scope){
 const limit=ATTEMPT_LIMITS[scope];
 if(!Object.hasOwn(ATTEMPT_LIMITS,scope)||!Number.isSafeInteger(now)||now<0)throw Error('Invalid limiter scope');
 const w=Math.floor(now/WINDOW),conn=await pool.getConnection();let transaction=false;
 try{
  await conn.beginTransaction();transaction=true;
  await conn.query('INSERT INTO aimh_owner_attempts(scope,window_id,attempts) VALUES(?,?,0) ON DUPLICATE KEY UPDATE scope=scope',[scope,w]);
  const rows=await conn.query('SELECT window_id,attempts FROM aimh_owner_attempts WHERE scope=? FOR UPDATE',[scope]);
  const row=rows[0];if(!row)throw Error('Limiter unavailable');
  const n=Number(row.window_id)===w?Number(row.attempts):0;
  if(!Number.isSafeInteger(n)||n<0)throw Error('Limiter unavailable');
  if(n<limit)await conn.query('UPDATE aimh_owner_attempts SET window_id=?,attempts=? WHERE scope=?',[w,n+1,scope]);
  await conn.commit();transaction=false;
  return n<limit?{scope,window:w}:null;
 }catch(e){if(transaction){try{await conn.rollback();}catch{try{conn.destroy();}catch{}}}throw e;}
 finally{try{await conn.release();}catch{}}
}
export async function refundOwnerAttempt(pool,reservation){
 if(!reservation||!Object.hasOwn(ATTEMPT_LIMITS,reservation.scope)||!Number.isSafeInteger(reservation.window))return;
 await pool.query('UPDATE aimh_owner_attempts SET attempts=attempts-1 WHERE scope=? AND window_id=? AND attempts>0',[reservation.scope,reservation.window]);
}
