import {createHmac,timingSafeEqual} from 'node:crypto';
// RFC 6238 HMAC-SHA1, 6 digits, 30s, high-entropy independent secret.
export function totpAt(secret,step){
 if(!Buffer.isBuffer(secret)||secret.length<20||!Number.isSafeInteger(step)||step<0)throw Error('Invalid TOTP configuration');
 const counter=Buffer.alloc(8);counter.writeBigUInt64BE(BigInt(step));
 const h=createHmac('sha1',secret).update(counter).digest(),offset=h[h.length-1]&15;
 return String((h.readUInt32BE(offset)&0x7fffffff)%1000000).padStart(6,'0');
}
export function makeOwnerFactor({pool,secret,clock=Date.now}){
 if(!Buffer.isBuffer(secret)||secret.length<20||secret.length>64)throw Error('Owner factor required');
 const key=Buffer.from(secret);
 return async otp=>{
  if(typeof otp!=='string'||!/^[0-9]{6}$/.test(otp))return false;
  const step=Math.floor(clock()/30000);
  if(!Number.isSafeInteger(step)||step<1)return false;
  const matches=[step-1,step,step+1].filter(s=>timingSafeEqual(Buffer.from(totpAt(key,s)),Buffer.from(otp)));
  if(!matches.length)return false;
  // Atomic monotonic update: exactly one acceptance across workers.
  const r=await pool.query('UPDATE aimh_owner_factor SET last_step=? WHERE id=1 AND last_step<?',[Math.max(...matches),Math.max(...matches)]);
  return r.affectedRows===1;
 };
}
