import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,chmod,readFile,writeFile,lstat,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {enrollReader,enrollFile} from '../scripts/nomade-enable-client.mjs';
import {HOME_SESSION_DEFAULT} from '../src/home-session-refresh.mjs';
const base={profile:'home-connector-preview',origin:'https://nomade.example.invalid',encryptionKey:'fixture',sessionRefresh:false,adminUi:{enabled:true},documentary:{fixture:true}};
const callback='https://chatgpt.com/connector_platform_oauth_redirect';
test('reader enrollment preserves every other configuration field and refresh policy',()=>{
 const r=enrollReader(base,{provider:'chatgpt',callback});
 assert.equal(r.changed,true);
 const {chatgptClient,...rest}=r.config;
 assert.deepEqual(rest,base);
 assert.deepEqual(chatgptClient,{clientId:'nomade-home-chatgpt',redirectUri:callback});
 assert.equal(enrollReader(r.config,{provider:'chatgpt',callback}).changed,false);
 assert.throws(()=>enrollReader(r.config,{provider:'chatgpt',callback:'https://chatgpt.com/connector/oauth/new'}));
 for(const bad of ['https://other.example/callback','https://chatgpt.com/connector_platform_oauth_redirect?x=1',undefined])assert.throws(()=>enrollReader(base,{provider:'chatgpt',callback:bad}));
 for(const provider of ['claude','antigravity']){
  const c=enrollReader(base,{provider});
  assert.match(c.config[provider+'Client'].activation,/^[a-f0-9]{32}$/);
  assert.equal(enrollReader(c.config,{provider}).changed,false);
 }
});
test('a late reader can opt into renewal without replacing its callback or other policies',()=>{
 const config=enrollReader(base,{provider:'chatgpt',callback}).config;
 const {changed,config:next}=enrollReader(config,{provider:'chatgpt',sessionRefresh:true});
 assert.equal(changed,true);
 assert.equal(next.chatgptClient,config.chatgptClient);
 assert.deepEqual(next.sessionRefresh,{chatgpt:HOME_SESSION_DEFAULT});
 assert.equal(enrollReader(next,{provider:'chatgpt',sessionRefresh:true}).changed,false);
});
test('file enrollment is atomic, retains protected permissions and writes an exclusive backup',{skip:process.platform==='win32'&&'requires POSIX permissions'},async t=>{
 const dir=await mkdtemp(join(tmpdir(),'nomade-enroll-'));await chmod(dir,0o700);
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const path=join(dir,'config.json'),raw=JSON.stringify(base);
 await writeFile(path,raw,{mode:0o640});
 const r=await enrollFile(path,{provider:'chatgpt',callback});
 assert.equal(r.changed,true);
 assert.equal(await readFile(r.backup,'utf8'),raw);
 assert.equal((await lstat(r.backup)).mode&0o777,0o600);
 assert.equal((await lstat(path)).mode&0o777,0o640);
 assert.equal(JSON.parse(await readFile(path,'utf8')).chatgptClient.redirectUri,callback);
 assert.deepEqual(await enrollFile(path,{provider:'chatgpt',callback}),{changed:false});
 const linked=join(dir,'link.json');await symlink(path,linked);
 await assert.rejects(enrollFile(linked,{provider:'claude'}));
 await chmod(path,0o644);
 await assert.rejects(enrollFile(path,{provider:'claude'}));
});
