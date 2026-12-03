import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Memory, specs } from './memory.mjs';

const hash = s => createHash('sha256').update(s).digest('hex');
const scopes = new Set(['read','write','handoff']);
export function parseAgents(raw) {
  const list=JSON.parse(raw || '[]');
  if(!Array.isArray(list)||list.length<1||list.length>30)throw Error('Invalid demo agents configuration');
  const ids=new Set(),digests=new Set();
  for(const a of list){
    if(!a||typeof a.id!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(a.id)||typeof a.sha256!=='string'||!/^[a-f0-9]{64}$/.test(a.sha256)||!Array.isArray(a.scopes)||!a.scopes.length||a.scopes.some(s=>!scopes.has(s))||ids.has(a.id)||digests.has(a.sha256))throw Error('Invalid demo agent');
    ids.add(a.id);digests.add(a.sha256);
  }
  return list;
}
function authenticate(req, agents) {
  const h=req.headers.authorization;
  if(typeof h!=='string'||!/^Bearer [A-Za-z0-9_-]{43}$/.test(h))return null;
  const digest=Buffer.from(hash(h.slice(7)),'hex');
  return agents.find(a=>timingSafeEqual(digest,Buffer.from(a.sha256,'hex'))) || null;
}
function reply(res,status,data){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data));}
async function body(req){
  if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||''))throw Object.assign(Error('JSON required'),{status:415});
  const chunks=[];let size=0;
  for await(const chunk of req){size+=chunk.length;if(size>300000){throw Object.assign(Error('Request too large'),{status:413});}chunks.push(chunk);}
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw Object.assign(Error('Invalid JSON'),{status:400});}
}
const allowedHosts = (raw,port) => new Set((raw || '127.0.0.1:'+port+',localhost:'+port).split(',').map(s=>s.trim().toLowerCase()));
export function makeServer({agents,hosts,origin=null,memory=new Memory(hash),authenticateRequest=(req)=>authenticate(req,agents),toolSpecs=specs,allowedTool=()=>true,mode='synthetic-demo',resourceMetadata=null,adminRequest=null,vaultOnly=false,limitActor=null}) {
  if(limitActor!==null&&typeof limitActor!=='function')throw Error('Invalid actor limiter');
  for(const [name,s] of Object.entries(toolSpecs))if(s.serialization!==undefined&&s.serialization!=='text')throw Error('Invalid serialization for '+name);
  const mcpPath=vaultOnly?'/vault/mcp':'/mcp';
 const metadataPaths=vaultOnly?['/.well-known/oauth-protected-resource/vault/mcp']:['/.well-known/oauth-protected-resource','/.well-known/oauth-protected-resource/mcp'];
 const server=createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    try{
      if(!hosts.has((req.headers.host||'').toLowerCase())||(req.headers.origin&&req.headers.origin!==origin)){return reply(res,403,{error:'Origin or host denied'});}
      if(!req.url||req.url.includes('?')||req.url.includes('#'))return reply(res,400,{error:'Query and fragment forbidden'});
      if(req.url==='/health'&&req.method==='GET')return reply(res,200,{status:'ok',mode});
      if(resourceMetadata && req.method==='GET' && metadataPaths.includes(req.url))return reply(res,200,resourceMetadata);
      if(adminRequest && req.url==='/admin/status' && req.method==='GET'){
        const status=await adminRequest(req);
        if(!status){res.setHeader('WWW-Authenticate','Bearer');return reply(res,401,{error:'Authentication required'});}
        return reply(res,200,status);
      }
      const actor=await authenticateRequest(req);
      if(!actor){
        const meta=resourceMetadata&&new URL(resourceMetadata.resource);
        const invalid=meta&&/^Bearer /i.test(req.headers.authorization??'');
        res.setHeader('WWW-Authenticate',meta?'Bearer resource_metadata="'+meta.origin+'/.well-known/oauth-protected-resource'+meta.pathname+'"'+(invalid?', error="invalid_token"':''):'Bearer');
        return reply(res,401,{error:'Authentication required'});
      }
      // Per-actor limit after authentication (AUD-31): returns seconds to wait, 0 when allowed.
      const wait=limitActor?limitActor(actor):0;
      if(wait>0){res.setHeader('Retry-After',String(wait));return reply(res,429,{error:'Too many requests'});}
      if(req.url===mcpPath){
        if(req.method!=='POST'){res.setHeader('Allow','POST');return reply(res,405,{error:'Stateless JSON POST only'});}
        const parsed=await body(req);
        if(Array.isArray(parsed))return reply(res,400,{error:'Batch messages unsupported'});
        const mcp=new Server({name:vaultOnly?'ai-memory-hub-approved-vault':'ai-memory-hub-demo',version:'0.1.0'},{capabilities:{tools:{}}});
        mcp.setRequestHandler(ListToolsRequestSchema,async()=>({tools:Object.entries(toolSpecs)
          .filter(([name,s])=>actor.scopes.includes(s.scope)&&allowedTool(actor,name))
          .map(([name,s])=>{
            const scope='mcp:'+s.scope;
            return {name,description:s.description||(vaultOnly?'Approved private vault read: ':'Synthetic Sandbox operation: ')+name,
              annotations:{readOnlyHint:s.readOnly??s.scope==='read',destructiveHint:s.scope==='write',openWorldHint:s.openWorld??s.scope!=='read'},
              ...(resourceMetadata?.scopes_supported?.includes(scope)?{_meta:{securitySchemes:[{type:'oauth2',scopes:[scope]}]}}:{}),
              inputSchema:{type:'object',properties:s.properties,required:s.required,additionalProperties:false}};
          })}));
        mcp.setRequestHandler(CallToolRequestSchema,async request=>{try{const value=await memory.call(actor,request.params.name,request.params.arguments??{});if(Object.hasOwn(toolSpecs,request.params.name)&&toolSpecs[request.params.name].serialization==='text')return {content:[{type:'text',text:JSON.stringify(value)}]};const structured=value&&typeof value==='object'&&!Array.isArray(value)&&Object.hasOwn(value,'content')?{note:value}:value;return {content:[{type:'text',text:JSON.stringify(value)}],structuredContent:structured};}catch(e){return {isError:true,content:[{type:'text',text:JSON.stringify({status:e.status||500,error:e.status?e.message:'Internal error'})}]};}});
        const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
        res.once('close',()=>{void mcp.close().catch(()=>{});});
        await mcp.connect(transport);await transport.handleRequest(req,res,parsed);return;
      }
      if(vaultOnly)return reply(res,404,{error:'Not found'});
      const match=/^\/api\/tools\/([a-z_]+)$/.exec(req.url);
      if(!match)return reply(res,404,{error:'Not found'});
      if(req.method!=='POST'){res.setHeader('Allow','POST');return reply(res,405,{error:'POST required'});}
      return reply(res,200,await memory.call(actor,match[1],await body(req)));
    }catch(e){if(!res.headersSent&&!res.destroyed)reply(res,e.status||500,{error:e.status?e.message:'Internal error'});else if(!res.writableEnded)res.destroy();}
  });
  server.requestTimeout=15000;server.headersTimeout=10000;server.maxHeadersCount=50;
  return server;
}
export function start(){
  if(process.env.MEMORY_HUB_MODE!=='synthetic-demo')throw Error('Refusing startup: synthetic-demo mode required');
  const port=Number(process.env.PORT||8787);
  if(!Number.isInteger(port)||port<1||port>65535)throw Error('Invalid port');
  const host=process.env.HOST||'127.0.0.1';
  if(host!=='127.0.0.1'&&process.env.ALLOW_EXTERNAL_SYNTHETIC_TEST!=='yes')throw Error('External listener disabled');
  const agents=parseAgents(process.env.DEMO_AGENTS_JSON);
  const server=makeServer({agents,hosts:allowedHosts(process.env.ALLOWED_HOSTS,port),origin:process.env.ALLOWED_ORIGIN||null});
  server.listen(port,host,()=>console.log('Synthetic demo listening'));
  return server;
}
