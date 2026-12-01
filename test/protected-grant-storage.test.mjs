import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import mariadb from 'mariadb';
import {createOidcAdapter} from '../src/oidc-adapter.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');

test('protected grant storage refuses writes when it cannot acquire the database lock',async()=>{
 const calls=[];
 const connection={
  async query(sql){
   calls.push(sql);
   assert.equal(sql,'SELECT GET_LOCK(?,5) AS acquired');
   return [{acquired:0}];
  },
  async release(){calls.push('release');},
  destroy(){assert.fail('A clean lock timeout should return the connection');}
 };
 const Adapter=createOidcAdapter({
  encryptionKey:randomBytes(32),
  protectGrantRevocation:true,
  pool:{
   async query(){assert.fail('Unserialized write');},
   async getConnection(){return connection;}
  }
 });
 await assert.rejects(new Adapter('RefreshConsent').upsert('fixture',{grantId:'fixture'},60),/storage lock unavailable/);
 assert.deepEqual(calls,['SELECT GET_LOCK(?,5) AS acquired','release']);
});

for(const scenario of [
 {name:'successful rollback and release',rollbackError:false,unlockError:false,returnError:false,final:['unlock','return']},
 {name:'rollback failure',rollbackError:true,unlockError:false,returnError:false,final:['destroy']},
 {name:'unlock failure',rollbackError:false,unlockError:true,returnError:false,final:['unlock','destroy']},
 {name:'connection return failure',rollbackError:false,unlockError:false,returnError:true,final:['unlock','return','destroy']}
]){
 test('protected grant storage handles '+scenario.name,async()=>{
  const calls=[];
  const connection={
   async query(sql){
    if(sql.startsWith('SELECT GET_LOCK')){calls.push('lock');return [{acquired:1}];}
    if(sql.startsWith('SELECT RELEASE_LOCK')){
     calls.push('unlock');
     if(scenario.unlockError)throw Error('fixture unlock failure');
     return [{released:1}];
    }
    calls.push('guard read');
    throw Error('fixture storage failure');
   },
   async beginTransaction(){calls.push('begin');},
   async commit(){assert.fail('Failed writes must not commit');},
   async rollback(){calls.push('rollback');if(scenario.rollbackError)throw Error('fixture rollback failure');},
   async release(){calls.push('return');if(scenario.returnError)throw Error('fixture return failure');},
   destroy(){calls.push('destroy');}
  };
  const Adapter=createOidcAdapter({
   encryptionKey:randomBytes(32),protectGrantRevocation:true,
   pool:{async query(){assert.fail('Unprotected storage query');},async getConnection(){return connection;}}
  });
  await assert.rejects(new Adapter('RefreshConsent').upsert('fixture',{grantId:'fixture'},60),
   scenario.returnError?/fixture return failure/:/fixture storage failure/);
  assert.deepEqual(calls,['lock','begin','guard read','rollback',...scenario.final]);
 });
}

test('protected grant storage refuses unbound entities and fails closed if the pool is unavailable',async()=>{
 let attempted=0;
 const Adapter=createOidcAdapter({
  encryptionKey:randomBytes(32),protectGrantRevocation:true,
  pool:{
   async query(){assert.fail('Unprotected storage query');},
   async getConnection(){attempted++;throw Error('fixture pool unavailable');}
  }
 });
 await assert.rejects(new Adapter('AccessToken').upsert('fixture',{fixture:true},60),/grant association/);
 await assert.rejects(new Adapter('RefreshConsent').upsert('fixture',{grantId:'other'},60),/grant association/);
 await assert.rejects(new Adapter('HomeDocumentConsent').upsert('fixture',{grantId:'other'},60),/grant association/);
 await assert.rejects(new Adapter('HomeDocumentConsent').upsert('fixture',{fixture:true},60),/grant association/);
 await assert.rejects(new Adapter('Grant').upsert('fixture',{grantId:'other'},60),/grant association/);
 assert.equal(attempted,0);
 await assert.rejects(new Adapter('Grant').upsert('fixture',{fixture:true},60),/fixture pool unavailable/);
 assert.equal(attempted,1);
});

function observePool(pool,observe){
 return {
  query:(...args)=>pool.query(...args),
  async getConnection(){
   const db=await pool.getConnection();
   return {
    async query(sql,args){return observe(sql,()=>db.query(sql,args));},
    beginTransaction:()=>db.beginTransaction(),
    commit:()=>db.commit(),
    rollback:()=>db.rollback(),
    release:()=>db.release(),
    destroy:()=>db.destroy()
   };
  }
 };
}

const storageUrl=process.env.NOMADE_STORAGE_TEST_URL;
test('MariaDB serializes protected metadata storage and durable denial across pools', {skip:!storageUrl,timeout:15000},async()=>{
 const url=new URL(storageUrl);
 assert.equal(url.protocol,'mariadb:');
 assert.equal(url.hostname,'127.0.0.1');
 assert.equal(url.pathname,'/aimh_test');
 const config={
  host:url.hostname,port:Number(url.port||3306),
  database:'aimh_test',user:decodeURIComponent(url.username),
  password:decodeURIComponent(url.password),connectionLimit:3,
  acquireTimeout:5000
 };
 const [poolA,poolB]=[mariadb.createPool(config),mariadb.createPool(config)];
 const [target,unrelated]=[randomUUID(),randomUUID()];
 const linkedId=randomUUID();
 const encryptionKey=randomBytes(32);
 const checked=Promise.withResolvers();
 const finishWrite=Promise.withResolvers();
 const revokeRequested=Promise.withResolvers();
 const adapter=pool=>createOidcAdapter({pool,encryptionKey,protectGrantRevocation:true});
 const keyHashes=[hash(target),hash(unrelated)];
 let writing,revoking;
 try{
  for(const file of ['004-oidc-store.sql','007-oidc-revoked-grants.sql']){
   await poolA.query(await readFile(new URL('../db/'+file,import.meta.url),'utf8'));
  }
  const [[a],[b]]=await Promise.all([poolA.query('SELECT CONNECTION_ID() AS id'),poolB.query('SELECT CONNECTION_ID() AS id')]);
  assert.notEqual(a.id,b.id);
  const Normal=adapter(poolA);
  const linked=new Normal('AccessToken');
  const consent=new Normal('HomeDocumentConsent');
  await consent.upsert(target,{grantId:target,policy:'fixture'},60);
  assert.deepEqual(await consent.find(target),{grantId:target,policy:'fixture'});
  await linked.upsert(linkedId,{grantId:target,fixture:true},60);
  await assert.rejects(linked.upsert(linkedId,{grantId:unrelated,fixture:true},60),/Conflicting protected grant association/);
  assert.deepEqual(await linked.find(linkedId),{grantId:target,fixture:true});
  const Writer=adapter(observePool(poolA,async(sql,query)=>{
   const result=await query();
   if(sql.startsWith('SELECT grant_hash FROM aimh_oidc_revoked_grants')){
    checked.resolve();
    await finishWrite.promise;
   }
   return result;
  }));
  const Revoker=adapter(observePool(poolB,async(sql,query)=>{
   const operation=query();
   if(sql.startsWith('SELECT GET_LOCK'))revokeRequested.resolve();
   return operation;
  }));
  writing=new Writer('RefreshConsent').upsert(target,{grantId:target,fixture:true},60);
  await Promise.race([checked.promise,writing.then(()=>assert.fail('Write finished before the barrier'))]);
  revoking=new Revoker('RefreshConsent').revokeByGrantId(target);
  await Promise.race([revokeRequested.promise,revoking.then(()=>assert.fail('Missing database lock'))]);
  assert.equal((await poolA.query('SELECT grant_hash FROM aimh_oidc_revoked_grants WHERE grant_hash=?',[keyHashes[0]])).length,0);
  finishWrite.resolve();
  await Promise.all([writing,revoking]);
  const Restarted=adapter(poolB);
  const metadata=new Restarted('RefreshConsent');
  assert.equal(await metadata.find(target),undefined);
  assert.equal(await new Restarted('HomeDocumentConsent').find(target),undefined);
  await assert.rejects(consent.upsert(target,{grantId:target,policy:'fixture'},60),/OIDC replay rejected/);
  assert.equal(await new Restarted('AccessToken').find(linkedId),undefined);
  await assert.rejects(metadata.upsert(target,{grantId:target,fixture:true},60),/OIDC replay rejected/);
  assert.equal((await poolB.query('SELECT grant_hash FROM aimh_oidc_revoked_grants WHERE grant_hash=?',[keyHashes[0]])).length,1);
  await metadata.upsert(unrelated,{grantId:unrelated,fixture:true},60);
  assert.deepEqual(await metadata.find(unrelated),{grantId:unrelated,fixture:true});
  await new Restarted('Grant').upsert(unrelated,{fixture:true},60);
  const codeId=randomUUID();
  const code=new Normal('AuthorizationCode');
  await code.upsert(codeId,{grantId:unrelated,fixture:true},60);
  const attempts=await Promise.allSettled([code.consume(codeId),new Restarted('AuthorizationCode').consume(codeId)]);
  assert.equal(attempts.filter(result=>result.status==='fulfilled').length,1);
  assert.match(attempts.find(result=>result.status==='rejected').reason.message,/OIDC replay rejected/);
  await new Restarted('Grant').destroy(unrelated);
  assert.equal(await metadata.find(unrelated),undefined);
  assert.equal(await code.find(codeId),undefined);
 }finally{
  finishWrite.resolve();
  await Promise.allSettled([writing,revoking]);
  try{
   await poolA.query("DELETE FROM aimh_oidc_store WHERE grant_hash IN (?,?) OR (kind='Grant' AND id_hash IN (?,?))",[...keyHashes,...keyHashes]);
   await poolA.query('DELETE FROM aimh_oidc_revoked_grants WHERE grant_hash IN (?,?)',keyHashes);
  }finally{
   await Promise.allSettled([poolA.end(),poolB.end()]);
  }
 }
});
