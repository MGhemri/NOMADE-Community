import {createHash,createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
const hash=value=>{
 if(typeof value!=='string'||!value.length||value.length>4096)throw Error('Invalid OIDC identifier');
 return createHash('sha256').update(value).digest('hex');
};
const optional=value=>value===undefined||value===null?null:hash(value);
const active='(expires_at IS NULL OR expires_at > ?)';
const SELECT='SELECT id_hash,ciphertext,consumed_at,grant_hash FROM aimh_oidc_store WHERE kind=? AND ';
const INS='INSERT INTO aimh_oidc_store(kind,id_hash,ciphertext,grant_hash,uid_hash,user_code_hash,expires_at) VALUES (?,?,?,?,?,?,?)';
const CONSUME='UPDATE aimh_oidc_store SET consumed_at=? WHERE kind=? AND id_hash=? AND consumed_at IS NULL AND '+active;
const grantBound=new Set(['AccessToken','AuthorizationCode','RefreshToken','RefreshConsent','HomeDocumentConsent']);
const consentBound=new Set(['RefreshConsent','HomeDocumentConsent']);
export function makeOidcCodec(key){
 if(!Buffer.isBuffer(key)||key.length!==32)throw Error('A 32-byte OIDC storage key is required');
 const secret=Buffer.from(key);
 return {
  encrypt(kind,id,payload){
   const raw=Buffer.from(JSON.stringify(payload),'utf8');
   if(raw.length>256*1024)throw Error('OIDC payload too large');
   const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',secret,iv);
   cipher.setAAD(Buffer.from(kind+':'+id));
   const body=Buffer.concat([cipher.update(raw),cipher.final()]);
   return Buffer.concat([Buffer.from([1]),iv,cipher.getAuthTag(),body]);
  },
  decrypt(kind,id,blob){
   const data=Buffer.from(blob);
   if(data.length<29||data.length>256*1024+29||data[0]!==1)throw Error('Invalid OIDC payload');
   const cipher=createDecipheriv('aes-256-gcm',secret,data.subarray(1,13));
   cipher.setAAD(Buffer.from(kind+':'+id));cipher.setAuthTag(data.subarray(13,29));
   const v=JSON.parse(Buffer.concat([cipher.update(data.subarray(29)),cipher.final()]).toString('utf8'));
   if(!v||typeof v!=='object'||Array.isArray(v))throw Error('Invalid OIDC payload');
   return v;
  }
 };
}
// Payloads are encrypted, lookup identifiers hashed. No implicit schema creation.
// Protected family mutations share a lock on one MariaDB server, including
// across pools. A transaction alone cannot lock a tombstone that does not exist.
export function createOidcAdapter({pool,encryptionKey,clock=Date.now,protectGrantRevocation=false,replayError=()=>new Error('OIDC replay rejected')}){
 if(typeof pool?.query!=='function'||typeof replayError!=='function')throw Error('OIDC adapter configuration required');
 const codec=makeOidcCodec(encryptionKey);
 if(typeof protectGrantRevocation!=='boolean')throw Error('Invalid grant protection setting');
 const deny=(db,grantHash)=>db.query('INSERT INTO aimh_oidc_revoked_grants(grant_hash,revoked_at) VALUES (?,?) ON DUPLICATE KEY UPDATE grant_hash=grant_hash',[grantHash,now()]);
 const denied=' AND NOT EXISTS (SELECT 1 FROM aimh_oidc_revoked_grants r WHERE r.grant_hash=aimh_oidc_store.grant_hash OR (aimh_oidc_store.kind=\'Grant\' AND r.grant_hash=aimh_oidc_store.id_hash))';
 const now=()=>{const t=clock();if(!Number.isSafeInteger(t)||t<0)throw Error('Invalid clock');return Math.floor(t/1000);};
 async function withGrantWrite(grantHash,write){
  if(!protectGrantRevocation||grantHash===null)return write(pool);
  const connection=await pool.getConnection();
  const name=hash('aimh-oidc-family:'+grantHash);
  let locked=false,reusable=false;
  try{
   const [result]=await connection.query('SELECT GET_LOCK(?,5) AS acquired',[name]);
   if(result?.acquired!==1&&result?.acquired!==1n){
    reusable=result?.acquired===0||result?.acquired===0n;
    throw Error('OIDC grant storage lock unavailable');
   }
   locked=true;
   await connection.beginTransaction();
   try{
    const value=await write(connection);
    await connection.commit();
    reusable=true;
    return value;
   }catch(e){
    try{await connection.rollback();reusable=true;}catch{}
    throw e;
   }
  }finally{
   if(locked&&reusable){
    try{
     const [result]=await connection.query('SELECT RELEASE_LOCK(?) AS released',[name]);
     reusable=result?.released===1||result?.released===1n;
    }catch{reusable=false;}
   }
   if(reusable){
    try{await connection.release();}
    catch(e){connection.destroy();throw e;}
   }else connection.destroy();
  }
 }
 return class MariaOidcAdapter{
  // Owner revocation by the stored grant reference (SHA-256 of the grant id): same lock, same durable tombstone, whole family removed.
  static async revokeFamilyByGrantRef(grantRef){
   if(typeof grantRef!=='string'||!/^[a-f0-9]{64}$/.test(grantRef))throw Error('Invalid grant reference');
   await withGrantWrite(grantRef,async db=>{
    await deny(db,grantRef);
    await db.query('DELETE FROM aimh_oidc_store WHERE grant_hash=? OR (kind=\'Grant\' AND id_hash=?)',[grantRef,grantRef]);
   });
  }
  constructor(kind){if(typeof kind!=='string'||!/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(kind))throw Error('Invalid OIDC model');this.kind=kind;}
  async upsert(id,payload,expiresIn){
   const h=hash(id),t=now();
   if(!payload||typeof payload!=='object'||Array.isArray(payload))throw Error('Invalid OIDC payload');
   if(expiresIn!==undefined&&expiresIn!==null&&(!Number.isSafeInteger(expiresIn)||expiresIn<=0||expiresIn>31536000))throw Error('Invalid OIDC TTL');
   const exp=expiresIn==null?null:t+expiresIn;
   const linkedGrant=optional(payload.grantId),grantHash=this.kind==='Grant'?h:linkedGrant;
   const bound=protectGrantRevocation&&grantBound.has(this.kind);
   if(protectGrantRevocation&&(bound&&!linkedGrant
     ||consentBound.has(this.kind)&&linkedGrant!==h
     ||this.kind==='Grant'&&linkedGrant!==null&&linkedGrant!==h)){
    throw Error('Invalid protected grant association');
   }
   const args=[this.kind,h,codec.encrypt(this.kind,h,payload),linkedGrant,optional(payload.uid),optional(payload.userCode),exp];
   await withGrantWrite(grantHash,async db=>{
    if(protectGrantRevocation&&grantHash&&(await db.query('SELECT grant_hash FROM aimh_oidc_revoked_grants WHERE grant_hash=?',[grantHash])).length)throw replayError();
    if(this.kind==='ReplayDetection'){
     if(exp===null)throw Error('ReplayDetection requires TTL');
     await db.query('DELETE FROM aimh_oidc_store WHERE kind=? AND id_hash=? AND expires_at<=?',[this.kind,h,t]);
     try{await db.query(INS,args);}catch(e){if(e.code==='ER_DUP_ENTRY')throw replayError();throw e;}
     return;
    }
    if(bound){
     // The unique row is reserved even at READ COMMITTED. The family lock
     // alone would not serialize conflicting associations to different grants.
     await db.query(INS+' ON DUPLICATE KEY UPDATE id_hash=id_hash',args);
     const [row]=await db.query('SELECT grant_hash FROM aimh_oidc_store WHERE kind=? AND id_hash=? FOR UPDATE',[this.kind,h]);
     if(row?.grant_hash!==grantHash)throw Error('Conflicting protected grant association');
     await db.query('UPDATE aimh_oidc_store SET ciphertext=?,uid_hash=?,user_code_hash=?,expires_at=? WHERE kind=? AND id_hash=? AND grant_hash=?',
      [args[2],args[4],args[5],exp,this.kind,h,grantHash]);
     return;
    }
    await db.query(INS+' ON DUPLICATE KEY UPDATE ciphertext=VALUES(ciphertext),grant_hash=VALUES(grant_hash),uid_hash=VALUES(uid_hash),user_code_hash=VALUES(user_code_hash),expires_at=VALUES(expires_at)',args);
   });
  }
  async lookup(column,value){
   if(!['id_hash','uid_hash','user_code_hash'].includes(column))throw Error('Invalid lookup');
   const rows=await pool.query(SELECT+column+'=? AND '+active+(protectGrantRevocation?denied:'')+' LIMIT 2',[this.kind,hash(value),now()]);
   if(rows.length===0)return undefined;
   if(rows.length!==1)throw Error('Ambiguous OIDC lookup');
   const row=rows[0],v=codec.decrypt(this.kind,row.id_hash,row.ciphertext);
   if(protectGrantRevocation&&grantBound.has(this.kind)){
    const linked=optional(v.grantId);
    if(!linked||linked!==row.grant_hash||consentBound.has(this.kind)&&linked!==row.id_hash)return undefined;
   }
   if(row.consumed_at!==null&&row.consumed_at!==undefined)v.consumed=Number(row.consumed_at);
   return v;
  }
  async find(id){return this.lookup('id_hash',id);}
  async findByUid(uid){return this.lookup('uid_hash',uid);}
  async findByUserCode(code){return this.lookup('user_code_hash',code);}
  async consume(id){
   const h=hash(id),t=now();
   if(!protectGrantRevocation||!grantBound.has(this.kind)){
    const result=await pool.query(CONSUME,[t,this.kind,h,t]);
    if(result.affectedRows!==1)throw replayError();
    return;
   }
   const [row]=await pool.query('SELECT grant_hash FROM aimh_oidc_store WHERE kind=? AND id_hash=? AND '+active,[this.kind,h,t]);
   if(!row?.grant_hash)throw replayError();
   const grantHash=row.grant_hash;
   const consumed=await withGrantWrite(grantHash,async db=>{
    const current=now();
    const result=await db.query(CONSUME+' AND grant_hash=?'+denied,[current,this.kind,h,current,grantHash]);
    if(result.affectedRows===1)return true;
    if(this.kind!=='RefreshToken')return false;
    const [used]=await db.query('SELECT id_hash FROM aimh_oidc_store WHERE kind=? AND id_hash=? AND grant_hash=? AND consumed_at IS NOT NULL AND '+active,[this.kind,h,grantHash,current]);
    if(used)await deny(db,grantHash);
    return false;
   });
   // Commit the durable deny marker before returning a protocol error.
   if(!consumed)throw replayError();
  }
  async destroy(id){
   const h=hash(id),grantHash=this.kind==='Grant'?h:null;
   if(protectGrantRevocation&&grantBound.has(this.kind)){
    const [row]=await pool.query('SELECT grant_hash FROM aimh_oidc_store WHERE kind=? AND id_hash=?',[this.kind,h]);
    if(!row)return;
    if(!row.grant_hash)throw Error('Invalid protected grant association');
    await withGrantWrite(row.grant_hash,db=>db.query('DELETE FROM aimh_oidc_store WHERE kind=? AND id_hash=? AND grant_hash=?',[this.kind,h,row.grant_hash]));
    return;
   }
   await withGrantWrite(grantHash,async db=>{
    if(protectGrantRevocation&&grantHash)await deny(db,grantHash);
    await db.query('DELETE FROM aimh_oidc_store WHERE kind=? AND id_hash=?',[this.kind,h]);
   });
  }
  async revokeByGrantId(grantId){
   const h=hash(grantId);
   await withGrantWrite(h,async db=>{
    if(protectGrantRevocation)await deny(db,h);
    await db.query('DELETE FROM aimh_oidc_store WHERE kind=? AND grant_hash=?',[this.kind,h]);
   });
  }
 };
}
