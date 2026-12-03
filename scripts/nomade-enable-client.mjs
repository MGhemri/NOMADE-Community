#!/usr/bin/env node
// Enroll a predefined reader in an existing Home installation. No new credentials
// are printed, no vault data is read, and no process is automatically restarted.
import {randomBytes} from 'node:crypto';
import {constants} from 'node:fs';
import {open,lstat,rename,unlink} from 'node:fs/promises';
import {dirname,isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {homeConnectorIdentity,parseChatGptHomeClient,parseClaudeHomeClient,parseAntigravityHomeClient,claudeClientId,antigravityClientId} from '../src/home-connector-identity.mjs';
import {HOME_SESSION_DEFAULT,parseHomeSessionRefresh} from '../src/home-session-refresh.mjs';

export function enrollReader(config,{provider,callback,sessionRefresh=false}){
 if(config?.profile!=='home-connector-preview')throw Error('Existing Home configuration required');
 homeConnectorIdentity(config.origin);
 if(!['chatgpt','claude','antigravity'].includes(provider))throw Error('Unknown provider');
 if(provider!=='chatgpt'&&callback!==undefined)throw Error('Only ChatGPT accepts a supplied callback');
 const key=provider+'Client';
 const parsers={chatgpt:parseChatGptHomeClient,claude:parseClaudeHomeClient,antigravity:parseAntigravityHomeClient};
 const readers={chatgpt:parseChatGptHomeClient(config.chatgptClient),claude:parseClaudeHomeClient(config.claudeClient),antigravity:parseAntigravityHomeClient(config.antigravityClient)};
 parseHomeSessionRefresh(config.sessionRefresh,readers);
 const existing=config[key];
 const candidate=provider==='chatgpt'?{clientId:'nomade-home-chatgpt',redirectUri:callback??existing?.redirectUri}
 :{clientId:provider==='claude'?claudeClientId:antigravityClientId,redirectUri:provider==='claude'?'https://claude.ai/api/mcp/auth_callback':'https://antigravity.google/oauth-callback',activation:randomBytes(16).toString('hex')};
 parsers[provider](candidate);
 if(existing&&existing.redirectUri!==candidate.redirectUri)throw Error('Existing callback differs; use the planned credential migration procedure');
 const enableRefresh=sessionRefresh&&!Object.hasOwn(config.sessionRefresh||{},provider);
 const addMemory=config.agentMemory===true&&config.propose?.enabled===true&&!(config.propose.identities??[]).includes(provider);
 if(existing&&!enableRefresh&&!addMemory)return {changed:false,config};
 const next={...config,[key]:existing??candidate};
 if(enableRefresh)next.sessionRefresh={...config.sessionRefresh,[provider]:{...HOME_SESSION_DEFAULT}};
 if(addMemory)next.propose={...config.propose,identities:[...config.propose.identities,provider],projectInitIdentities:[...(config.propose.projectInitIdentities??[]),provider]};
 parseHomeSessionRefresh(next.sessionRefresh,{...readers,[provider]:parsers[provider](next[key])});
 return {changed:true,config:next};
}

export async function enrollFile(path,options){
 if(!isAbsolute(path))throw Error('Absolute config path required');
 const dir=await lstat(dirname(path));
 if(!dir.isDirectory()||dir.isSymbolicLink()||(dir.mode&0o027)||dir.uid!==process.getuid())throw Error('Protected owner configuration directory required');
 const lockPath=path+'.enroll.lock';
 const lock=await open(lockPath,'wx',0o600);
 let temporary=null,backup=null;
 try{
  const input=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  let raw,stat;
  try{stat=await input.stat();if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid()||(stat.mode&0o037))throw Error('Protected owner configuration required');raw=await input.readFile('utf8');}finally{await input.close();}
  const result=enrollReader(JSON.parse(raw),options);
  if(!result.changed)return {changed:false};
  const suffix=randomBytes(8).toString('hex');
  backup=path+'.before-enroll-'+suffix;
  temporary=path+'.enroll-'+suffix;
  const b=await open(backup,'wx',0o600);
  try{await b.writeFile(raw);await b.sync();}finally{await b.close();}
  const output=await open(temporary,'wx',0o600);
  try{await output.writeFile(JSON.stringify(result.config,null,1)+'\n');await output.chown(stat.uid,stat.gid);await output.chmod(stat.mode&0o777);await output.sync();}finally{await output.close();}
  // Refuse a concurrent owner edit before atomically replacing the old file.
  const current=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{const st=await current.stat();if(st.ino!==stat.ino||st.dev!==stat.dev||await current.readFile('utf8')!==raw)throw Error('Configuration changed during enrollment');}finally{await current.close();}
  await rename(temporary,path);temporary=null;
  const parent=await open(dirname(path),'r');
  try{await parent.sync();}finally{await parent.close();}
  return {changed:true,backup};
 }finally{if(temporary)await unlink(temporary).catch(()=>{});await lock.close();await unlink(lockPath);}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const {values,positionals}=parseArgs({allowPositionals:true,options:{config:{type:'string',default:'/etc/nomade/config.json'},callback:{type:'string'},'session-refresh':{type:'boolean'}}});
  if(positionals.length!==1)throw Error('Usage: nomade-enable-client.mjs chatgpt|claude|antigravity [--callback URL] [--session-refresh] [--config FILE]');
  const result=await enrollFile(values.config,{provider:positionals[0],callback:values.callback,sessionRefresh:values['session-refresh']});
  console.log(result.changed?'Reader settings saved. Protected backup: '+result.backup+'. Restart NOMADE to apply the change.':'Reader settings already match. No change made.');
 }catch{console.error('Enrollment refused. Check provider, exact callback and protected configuration. No credentials were printed.');process.exitCode=1;}
}
