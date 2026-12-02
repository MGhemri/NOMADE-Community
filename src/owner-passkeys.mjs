import {createHash} from 'node:crypto';
import {generateRegistrationOptions,verifyRegistrationResponse,generateAuthenticationOptions,verifyAuthenticationResponse} from '@simplewebauthn/server';
import {decodeClientDataJSON} from '@simplewebauthn/server/helpers';
// Owner WebAuthn passkeys. Exact RP ID and origin, user verification required,
// single-use challenges bound to one purpose and one session or interaction,
// atomic signature counter. Enrollment is only reachable from an already
// authenticated owner session (see local-admin-console). The existing owner
// secret + TOTP path stays available as fallback.
const hash=s=>createHash('sha256').update(s).digest('hex');
const b64u=/^[A-Za-z0-9_-]{16,1366}$/;
const CHALLENGE_TTL=120,MAX_ACTIVE=10;
const USER_ID=new Uint8Array(createHash('sha256').update('aimh-owner').digest().subarray(0,16));
const TRANSPORTS=['ble','cable','hybrid','internal','nfc','smart-card','usb'];
export function makeOwnerPasskeys({pool,rpID,origin,clock=Date.now}){
 if(typeof pool?.query!=='function'||typeof rpID!=='string'||!/^[a-z0-9.-]{1,253}$/.test(rpID)||typeof origin!=='string')throw Error('Explicit passkey configuration required');
 const o=new URL(origin);
 if(o.origin!==origin||o.hostname!==rpID||(o.protocol!=='https:'&&!(o.protocol==='http:'&&o.hostname==='localhost')))throw Error('Exact HTTPS passkey origin required');
 const now=()=>{const t=Math.floor(clock()/1000);if(!Number.isSafeInteger(t)||t<1)throw Error('Invalid clock');return t;};
 const bind=(purpose,binding)=>{if(!['register','authenticate'].includes(purpose)||typeof binding!=='string'||!binding||binding.length>256)throw Error('Invalid passkey binding');return hash(purpose+':'+binding);};
 async function store(purpose,binding,challenge){
  await pool.query('INSERT INTO aimh_webauthn_challenges(challenge_hash,purpose,binding_hash,expires_at) VALUES(?,?,?,?)',[hash(challenge),purpose,bind(purpose,binding),now()+CHALLENGE_TTL]);
 }
 // Consumed before verification: a challenge is single use even on failure.
 async function consume(purpose,binding,response){
  let challenge;
  try{challenge=decodeClientDataJSON(response.response.clientDataJSON).challenge;}catch{return null;}
  if(typeof challenge!=='string'||!b64u.test(challenge))return null;
  const t=now();
  const r=await pool.query('UPDATE aimh_webauthn_challenges SET consumed_at=? WHERE challenge_hash=? AND purpose=? AND binding_hash=? AND consumed_at IS NULL AND expires_at>?',[t,hash(challenge),purpose,bind(purpose,binding),t]);
  return r.affectedRows===1?challenge:null;
 }
 const active=async()=>pool.query('SELECT credential_hash,credential_id,public_key,sign_count,transports FROM aimh_owner_passkeys WHERE revoked_at IS NULL ORDER BY created_at LIMIT 11');
 const transports=v=>Array.isArray(v)?v.filter(x=>TRANSPORTS.includes(x)):[];
 const shape=r=>r&&typeof r==='object'&&typeof r.id==='string'&&b64u.test(r.id)&&r.rawId===r.id&&r.type==='public-key'&&r.response&&typeof r.response==='object'&&typeof r.response.clientDataJSON==='string';
 return {
  rpID,origin,
  async registrationOptions(binding){
   const existing=await active();
   if(existing.length>=MAX_ACTIVE)throw Error('Too many passkeys');
   const options=await generateRegistrationOptions({rpName:'NOMADE',rpID,userName:'owner',userDisplayName:'Propriétaire',userID:USER_ID,attestationType:'none',timeout:CHALLENGE_TTL*1000,
    excludeCredentials:existing.map(c=>({id:c.credential_id,transports:c.transports?c.transports.split(','):undefined})),
    authenticatorSelection:{residentKey:'preferred',userVerification:'required'},supportedAlgorithmIDs:[-7,-257]});
   await store('register',binding,options.challenge);
   return options;
  },
  async register(binding,response,label,{firstOnly=false}={}){
   if(!shape(response)||typeof response.response.attestationObject!=='string')return false;
   if(typeof label!=='string'||!/^[\p{L}\p{N} ._-]{1,64}$/u.test(label))return false;
   const expectedChallenge=await consume('register',binding,response);
   if(!expectedChallenge)return false;
   let v;
   try{v=await verifyRegistrationResponse({response,expectedChallenge,expectedOrigin:origin,expectedRPID:rpID,requireUserVerification:true,supportedAlgorithmIDs:[-7,-257]});}catch{return false;}
   if(!v.verified||!v.registrationInfo||v.registrationInfo.userVerified!==true)return false;
   const c=v.registrationInfo.credential;
   const conn=await pool.getConnection();
   try{
    await conn.beginTransaction();
    const guard=await conn.query('SELECT id FROM aimh_owner_passkey_guard WHERE id=1 FOR UPDATE');
    if(guard.length!==1)throw Error('Passkey guard missing');
    const rows=await conn.query('SELECT credential_hash FROM aimh_owner_passkeys WHERE revoked_at IS NULL LIMIT 11 FOR UPDATE');
    if(rows.length>=(firstOnly?1:MAX_ACTIVE)){await conn.rollback();return false;}
    await conn.query('INSERT INTO aimh_owner_passkeys(credential_hash,credential_id,public_key,sign_count,transports,label,created_at) VALUES(?,?,?,?,?,?,?)',[hash(c.id),c.id,Buffer.from(c.publicKey),c.counter,transports(c.transports||response.response.transports).join(','),label,now()]);
    await conn.commit();return true;
   }catch(e){await conn.rollback();if(e.code==='ER_DUP_ENTRY')return false;throw e;}
   finally{conn.release();}
  },
  async authenticationOptions(binding){
   const creds=await active();
   if(!creds.length)return null;
   const options=await generateAuthenticationOptions({rpID,userVerification:'required',timeout:CHALLENGE_TTL*1000,allowCredentials:creds.map(c=>({id:c.credential_id,transports:c.transports?c.transports.split(','):undefined}))});
   await store('authenticate',binding,options.challenge);
   return options;
  },
  async authenticate(binding,response){
   if(!shape(response)||typeof response.response.authenticatorData!=='string'||typeof response.response.signature!=='string')return false;
   const expectedChallenge=await consume('authenticate',binding,response);
   if(!expectedChallenge)return false;
   const rows=await pool.query('SELECT credential_hash,credential_id,public_key,sign_count,transports FROM aimh_owner_passkeys WHERE credential_hash=? AND revoked_at IS NULL',[hash(response.id)]);
   if(rows.length!==1||rows[0].credential_id!==response.id)return false;
   const row=rows[0],stored=Number(row.sign_count);
   let v;
   try{v=await verifyAuthenticationResponse({response,expectedChallenge,expectedOrigin:origin,expectedRPID:rpID,requireUserVerification:true,credential:{id:row.credential_id,publicKey:new Uint8Array(row.public_key),counter:stored,transports:row.transports?row.transports.split(','):undefined}});}catch{return false;}
   if(!v.verified||v.authenticationInfo?.userVerified!==true)return false;
   // Atomic counter step: a concurrent replay of the same assertion loses.
   const r=await pool.query('UPDATE aimh_owner_passkeys SET sign_count=?,last_used_at=? WHERE credential_hash=? AND sign_count=? AND revoked_at IS NULL',[v.authenticationInfo.newCounter,now(),row.credential_hash,stored]);
   return r.affectedRows===1;
  },
  async list(){
   const rows=await pool.query('SELECT credential_hash,label,created_at,last_used_at FROM aimh_owner_passkeys WHERE revoked_at IS NULL ORDER BY created_at');
   return rows.map(r=>({id:r.credential_hash.slice(0,16),label:r.label,created_at:Number(r.created_at),last_used_at:r.last_used_at==null?null:Number(r.last_used_at)}));
  },
  async revoke(shortId){
   if(typeof shortId!=='string'||!/^[a-f0-9]{16}$/.test(shortId))return false;
   const r=await pool.query('UPDATE aimh_owner_passkeys SET revoked_at=? WHERE LEFT(credential_hash,16)=? AND revoked_at IS NULL',[now(),shortId]);
   return r.affectedRows===1;
  }
 };
}
// Minimal browser helper, served with a CSP nonce. No external script.
export const passkeyClientScript=`(()=>{
const d=s=>{s=s.replace(/-/g,'+').replace(/_/g,'/');const b=atob(s+'='.repeat((4-s.length%4)%4));return Uint8Array.from(b,c=>c.charCodeAt(0)).buffer;};
const e=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const post=async(u,body,csrf)=>{
 const r=await fetch(u,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-AIMH-CSRF':csrf},body:JSON.stringify(body)});
 if(r.ok)return r.json();
 const unavailable=r.status===404&&u.endsWith('/options')&&(await r.json().catch(()=>null))?.error==='no_passkey';
 throw new Error(unavailable?'no_passkey':'refused');
};
const out=c=>({id:c.id,rawId:e(c.rawId),type:c.type,clientExtensionResults:{},response:Object.fromEntries(['clientDataJSON','attestationObject','authenticatorData','signature','userHandle'].filter(k=>c.response[k]).map(k=>[k,e(c.response[k])]).concat(c.response.getTransports?[['transports',c.response.getTransports()]]:[]))});
const msg=t=>{const m=document.getElementById('pk-msg');if(m)m.textContent=t;};
document.querySelectorAll('[data-passkey]').forEach(btn=>btn.addEventListener('click',async ev=>{ev.preventDefault();
 const base=btn.dataset.passkey,csrf=btn.dataset.csrf,mode=btn.dataset.mode;
 try{const o=await post(base+'/options',{},csrf);
  if(mode==='register'){o.challenge=d(o.challenge);o.user.id=d(o.user.id);(o.excludeCredentials||[]).forEach(c=>c.id=d(c.id));
   const c=await navigator.credentials.create({publicKey:o});const label=(document.getElementById('pk-label')||{}).value||'passkey';
   const r=await post(base+'/verify',{response:out(c),label},csrf);
   if(r.redirect)location.assign(r.redirect);else location.reload();}
  else{o.challenge=d(o.challenge);(o.allowCredentials||[]).forEach(c=>c.id=d(c.id));
   const c=await navigator.credentials.get({publicKey:o});const r=await post(base+'/verify',{response:out(c)},csrf);location.assign(r.redirect);}
 }catch(x){
  const fr=document.documentElement.lang==='fr';
  msg(x.message==='no_passkey'
   ? (fr?'Aucune passkey active pour ce serveur. Utilisez le secret propriétaire et le code de sécurité.':'No active passkey for this server. Use the owner secret and security code.')
   : (fr?'Passkey refusée ou indisponible.':'Passkey denied or unavailable.'));
 }
}));})();`;
