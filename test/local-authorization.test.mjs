import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {randomBytes,generateKeyPairSync,createHash} from 'node:crypto';
import {makeLocalAuthorization} from '../src/local-authorization.mjs';
const token=()=>randomBytes(32).toString('base64url');
const freePort=()=>new Promise((resolve,reject)=>{const s=createServer();s.listen(0,'127.0.0.1',()=>{const {port}=s.address();s.close(e=>e?reject(e):resolve(port));});});
async function config(){
 const [port,cbPort]=await Promise.all([freePort(),freePort()]);
 const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
 return {pool:{query:async()=>[],getConnection:async()=>{throw Error('Unexpected SQL');}},port,clientId:'sandbox-reader',redirectUri:`http://127.0.0.1:${cbPort}/callback`,scopes:['mcp:read'],ownerCredentialHash:createHash('sha256').update(token()).digest('hex'),encryptionKey:randomBytes(32),cookieKey:token(),csrfKey:randomBytes(32),jwks:{keys:[{...privateKey.export({format:'jwk'}),use:'sig',alg:'RS256',kid:'test-key'}]},introspectionClientId:'sandbox-resource',introspectionClientSecret:token()};
}
test('authorization factory rejects external callback, excessive scopes and shared client',async()=>{
 const c=await config();
 for(const patch of [{redirectUri:'https://example.invalid/callback'},{scopes:['mcp:admin']},{introspectionClientId:c.clientId}])assert.throws(()=>makeLocalAuthorization({...c,...patch}));
});
test('authorization server serves discovery but no fake interaction',async()=>{
 const c=await config(),a=makeLocalAuthorization(c);
 await a.listen();
 try{
  const r=await fetch(a.issuer+'/.well-known/openid-configuration');
  assert.equal(r.status,200);
  const d=await r.json();assert.equal(d.issuer,a.issuer);assert.ok(d.code_challenge_methods_supported.includes('S256'));assert.equal(d.registration_endpoint,undefined);
  const fake=await fetch(a.issuer+'/interaction/not-a-real-interaction');assert.notEqual(fake.status,200);
 }finally{await new Promise(resolve=>{a.server.close(resolve);a.server.closeIdleConnections?.();});}
});
