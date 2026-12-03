import {uiText,withUiLanguage} from './ui-language.mjs';
import {createServer} from 'node:http';
import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import Provider,{errors} from 'oidc-provider';
import {createOidcAdapter} from './oidc-adapter.mjs';
import {reserveOwnerAttempt,refundOwnerAttempt} from './owner-attempts.mjs';
import {passkeyClientScript} from './owner-passkeys.mjs';
import {authPage,UI_CSP} from './admin-ui.mjs';
import {makeInternalIntrospector} from './internal-introspection.mjs';
import {missionClients} from './mission-clients.mjs';
import {vaultClients} from './vault-clients.mjs';
import {homeFixtureIdentity} from './home-fixture-identity.mjs';
import {homeConnectorIdentity,parseAntigravityHomeClient,parseChatGptHomeClient,parseClaudeHomeClient} from './home-connector-identity.mjs';
import {HOME_MEMORY_SESSION} from './home-session-refresh.mjs';
import {REFRESH_CHAIN_SECONDS,exactResource,matchesHomeRefreshConsent,parseRefreshClients,policyRefreshTtl,refreshPolicyHash} from './refresh-policy.mjs';

const account='owner';
const allowed=['mcp:read','mcp:write','mcp:handoff'];
const token=/^[A-Za-z0-9_-]{43}$/;
const sha=/^[a-f0-9]{64}$/;
const hash=s=>createHash('sha256').update(s).digest('hex');
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const baseHeaders={'Cache-Control':'no-store','X-Frame-Options':'DENY','X-Content-Type-Options':'nosniff','Referrer-Policy':'same-origin'};
function send(res,status,html,csp="default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",script=null,documentary=false){
 res.writeHead(status,{...baseHeaders,'Content-Security-Policy':csp,'Content-Type':'text/html; charset=utf-8'});
 const label=documentary?'NOMADE HOME - MÉMOIRE DOCUMENTAIRE':'TEST LOCAL - DONNÉES FICTIVES';
 res.end(`<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>NOMADE - ${uiText("Authorization","Autorisation")}</title><style>body{font:16px system-ui;background:#101826;color:#eef2f7;margin:40px auto;padding:20px;max-width:540px}form{background:#1b283a;padding:24px;border-radius:12px}input,button{font:inherit;padding:12px;margin:8px 0;border-radius:6px}input{width:90%}button{cursor:pointer}</style><main><small>`+label+'</small>'+html+'</main>'+(script?'<script nonce="'+script.nonce+'">'+script.code+'</script>':'')+'</html>');
}
async function readForm(req){
 if(!/^application\/x-www-form-urlencoded(?:;.*)?$/i.test(req.headers['content-type']||''))throw Error('Invalid form');
 let n=0;const chunks=[];for await(const c of req){n+=c.length;if(n>4096)throw Error('Invalid form');chunks.push(c);}
 const f=new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
 if([...f.keys()].some(k=>!['csrf','credential','decision','otp'].includes(k))||['csrf','decision'].some(k=>f.getAll(k).length!==1))throw Error('Invalid form');
 if(f.getAll('otp').length>1||f.getAll('credential').length>1)throw Error('Invalid form');
 return f;
}
// Local authorization server, never an automatic test consent handler.
// Pre-registered public clients only, no DCR. Refresh tokens only for
// read-only clients listed in an explicit per-client policy.
async function readJson(req){
 if(!/^application\/json(?:;.*)?$/i.test(req.headers['content-type']||''))throw Error('Invalid body');
 let n=0;const chunks=[];for await(const c of req){n+=c.length;if(n>16384)throw Error('Invalid body');chunks.push(c);}
 const v=JSON.parse(Buffer.concat(chunks).toString('utf8'));
 if(!v||typeof v!=='object'||Array.isArray(v))throw Error('Invalid body');
 return v;
}
const json=(res,status,body)=>{res.writeHead(status,{...baseHeaders,'Content-Type':'application/json'});res.end(JSON.stringify(body));};
const PROPOSER_ID=Object.freeze({claude:'nomade-home-claude-proposer',antigravity:'nomade-home-antigravity-proposer'});
const PROPOSER_CALLBACK_OWNER=Object.freeze({'nomade-home-chatgpt-proposer':'chatgpt','nomade-home-claude-proposer':'claude','nomade-home-antigravity-proposer':'antigravity'});
// A proposal identity is its own client (never the reader's), on the SAME recorded callback as the reader of the same agent, never another origin.
function parseHomeProposeClient(client,readers){
 if(!client||typeof client!=='object'||Object.keys(client).length!==1||!Object.hasOwn(PROPOSER_CALLBACK_OWNER,client.clientId))throw Error('Exact Home proposal client required');
 const reader=readers[PROPOSER_CALLBACK_OWNER[client.clientId]];
 if(!reader)throw Error('Exact Home proposal client required');
 return Object.freeze({clientId:client.clientId,redirectUri:reader.redirectUri});
}
const baseSend=send;

export function makeLocalAuthorization({pool,port,clientId,redirectUri,scopes,ownerCredentialHash,encryptionKey,cookieKey,csrfKey,jwks,introspectionClientId,introspectionClientSecret,secure=false,acceptRequest,secondFactor,chatgptRedirectUri,chatgptRefreshEnabled=false,missionEnabled=false,antigravityRedirectUri,vaultEnabled=false,vaultChatgptRedirectUri,vaultAntigravityRedirectUri,vaultProposeEnabled=false,vaultClaudeProposeEnabled=false,vaultClaudeEnabled=false,vaultRelayEnabled=false,vaultAntigravityAppEnabled=false,vaultAntigravityRemoteEnabled=false,vaultClaudeCodeEnabled=false,refreshClients,passkeys=null,consentReauthSeconds=300,homeFixtureOrigin,homeConnectorOrigin,homeChatGptClient,homeDocumentConsent,homeDocumentary,homeClaudeClient,homeClaudeConsent,homeAntigravityClient,homeAntigravityConsent,homeProposeClient,homeProposeConsent,homeProposeClients,homeMemoryClients=[],homeMemoryRefresh=true,homeAutoPublish=false,homeDurable=false,homeFixture=false,homeSessionRefresh,ui=false,legacyHub=null}){
 if(typeof ui!=='boolean')throw Error('Explicit UI switch required');
 // Consents may be given as a function so a controlled snapshot refresh can move them; the value is re-read on every check.
 const consentNow=v=>typeof v==='function'?v():v;
 const docConsent0=consentNow(homeDocumentConsent),claudeConsent0=consentNow(homeClaudeConsent),antiConsent0=consentNow(homeAntigravityConsent);
 const evalBool=v=>typeof v==='function'?Boolean(v()):Boolean(v);
 if(homeConnectorOrigin!==undefined&&homeFixtureOrigin!==undefined)throw Error('Separate Home profiles required');
 const home=homeConnectorOrigin!==undefined?homeConnectorIdentity(homeConnectorOrigin)
   :homeFixtureOrigin===undefined?null:homeFixtureIdentity(homeFixtureOrigin);
 const homeClient=parseChatGptHomeClient(homeChatGptClient);
 const claude=parseClaudeHomeClient(homeClaudeClient);
 const antigravity=parseAntigravityHomeClient(homeAntigravityClient);
 if(homeClient&&homeConnectorOrigin===undefined)throw Error('Explicit Home connector required');
if(docConsent0!==undefined&&(typeof docConsent0!=='string'||!sha.test(docConsent0)||!homeClient))throw Error('Documentary authorization requires an explicit ChatGPT client');
 if(claude ? homeConnectorOrigin===undefined||typeof claudeConsent0!=='string'||!sha.test(claudeConsent0)||claudeConsent0===docConsent0
   : claudeConsent0!==undefined)throw Error('Separate Claude Home documentary consent required');
 if(antigravity ? homeConnectorOrigin===undefined||typeof antiConsent0!=='string'||!sha.test(antiConsent0)
   ||antiConsent0===docConsent0||antiConsent0===claudeConsent0
   : antiConsent0!==undefined)throw Error('Separate Antigravity Home documentary consent required');
 // Optional Home proposal client: its own client, audience, scope and consent, only next to the documentary reader.
 // Optional Home proposal identities (legacy single `homeProposeClient` or `homeProposeClients: [{clientId, consent}]`): each its own client, audience, scope and consent.
 const hasReaderConsent=Boolean(docConsent0||claudeConsent0||antiConsent0);
 if(homeDocumentary!==undefined&&(typeof homeDocumentary!=='boolean'||homeConnectorOrigin===undefined||(!homeDocumentary&&hasReaderConsent)))throw Error('Invalid Home documentary authorization flag');
 const documentary=homeDocumentary??hasReaderConsent;
 const proposerInputs=homeProposeClients!==undefined?homeProposeClients:homeProposeClient===undefined?[]:[{...homeProposeClient,consent:homeProposeConsent}];
 if(!Array.isArray(proposerInputs)||proposerInputs.length>3)throw Error('Invalid Home proposal clients');
 const proposers=new Map();
 for(const input of proposerInputs){
  const {consent,projectInit=false,...bare}=input??{};
  const p=parseHomeProposeClient(bare,{chatgpt:homeClient,claude,antigravity});
  const policy=consentNow(consent);
  if(typeof projectInit!=='boolean')throw Error('Invalid project creation permission');
  if(proposers.has(p.clientId)||homeConnectorOrigin===undefined||!hasReaderConsent||typeof policy!=='string'||!sha.test(policy)||policy===docConsent0||policy===claudeConsent0||policy===antiConsent0||[...proposers.values()].some(o=>consentNow(o.consent)===policy))throw Error('Home proposals require a distinct documentary consent');
  proposers.set(p.clientId,{...p,consent,projectInit});
 }
 if(proposerInputs.length===0&&(homeProposeConsent!==undefined))throw Error('Home proposal consent without a proposal client');
 if(home&&(!secure||port!==home.port||!Array.isArray(scopes)||scopes.length!==1||scopes[0]!=='mcp:read'
   ||chatgptRedirectUri!==undefined||chatgptRefreshEnabled||missionEnabled||vaultEnabled||refreshClients!==undefined)){
  throw Error('Home authorization must remain read-only with legacy refresh and relay disabled');
 }
 if(homeSessionRefresh!==undefined&&(!home||homeConnectorOrigin===undefined))throw Error('Home session refresh requires the Home connector');
 // Legacy Hub identity (HTTPS without a Home identity) is injected by its own entry
 // point, never imported here: NOMADE Home never loads the legacy identity (AUD-34).
 const hub=()=>{if(!legacyHub||typeof legacyHub.host!=='string'||typeof legacyHub.resource!=='string'||typeof legacyHub.vaultResource!=='string')throw Error('Explicit public identity required');return legacyHub;};
 const resource=home?.resource??(secure?hub().resource:'https://synthetic.invalid/mcp');
 if(secure&&(typeof acceptRequest!=='function'||typeof secondFactor!=='function'))throw Error('HTTPS guard and second factor required');
 if(!Number.isInteger(port)||port<1||port>65535||!sha.test(ownerCredentialHash)||!Buffer.isBuffer(encryptionKey)||encryptionKey.length!==32||!token.test(cookieKey)||!Buffer.isBuffer(csrfKey)||csrfKey.length!==32||!jwks||!Array.isArray(jwks.keys)||jwks.keys.length<1)throw Error('Explicit authorization configuration required');
 if(typeof clientId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(clientId)||typeof introspectionClientId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(introspectionClientId)||clientId===introspectionClientId||!token.test(introspectionClientSecret)||!Array.isArray(scopes)||!scopes.length||scopes.some(s=>!allowed.includes(s)))throw Error('Invalid client configuration');
 const callback=new URL(redirectUri);
 if(callback.protocol!=='http:'||callback.hostname!=='127.0.0.1'||!callback.port||callback.username||callback.password||callback.search||callback.hash||callback.pathname!=='/callback'||Number(callback.port)===port)throw Error('Exact separate loopback callback required');
 const host=home?.host??(secure?hub().host:'127.0.0.1:'+port);
 const issuer=home?.origin??((secure?'https://':'http://')+host);
 const permitted=[...new Set(scopes)];
 const {cloud,anti}=missionClients({chatgptRedirectUri,missionEnabled,antigravityRedirectUri,chatgptRefreshEnabled});
 if(anti&&(!secure||[clientId,introspectionClientId].includes(anti.clientId)||redirectUri===anti.redirectUri))throw Error('Separate mission client required');
 if(cloud&&(!secure||cloud.clientId===clientId||cloud.clientId===introspectionClientId))throw Error('Separate HTTPS ChatGPT client required');
 const clients=documentary?new Map():new Map([[clientId,{clientId,redirectUri,scopes:permitted}]]);
 if(homeClient){
  if([clientId,introspectionClientId].includes(homeClient.clientId))throw Error('Separate ChatGPT Home client required');
  clients.set(homeClient.clientId,homeClient);
 }
if(claude){
  if([clientId,introspectionClientId].includes(claude.clientId))throw Error('Separate Claude Home client required');
  clients.set(claude.clientId,claude);
 }
 if(antigravity){
  if([clientId,introspectionClientId].includes(antigravity.clientId))throw Error('Separate Antigravity Home client required');
  clients.set(antigravity.clientId,antigravity);
 }
 for(const pr of proposers.values()){
  if([clientId,introspectionClientId,homeClient?.clientId,claude?.clientId,antigravity?.clientId].includes(pr.clientId))throw Error('Separate Home proposal client required');
  clients.set(pr.clientId,{clientId:pr.clientId,redirectUri:pr.redirectUri,scopes:['mcp:propose'],resource:home.proposeResource});
 }
 const homeMemory=new Map();
 if(!Array.isArray(homeMemoryClients)||homeMemoryClients.length>3||homeMemoryClients.length&&!homeConnectorOrigin)throw Error('Invalid combined Home clients');
 for(const pair of homeMemoryClients){
  const {clientId: id, readerId, proposeId}=pair;
  const reader=[homeClient,claude,antigravity].find(item=>item?.clientId===readerId);
  const proposal=proposers.get(proposeId);
  if(!reader||!proposal||id!==readerId+'-memory'||proposeId!==readerId+'-proposer'||clients.has(id))throw Error('Invalid combined Home client');
  homeMemory.set(id,{readerId,proposeId});
  clients.set(id,{clientId:id,redirectUri:reader.redirectUri,scopes:['mcp:read','mcp:propose']});
 }
 if(cloud)clients.set(cloud.clientId,cloud);
 if(anti)clients.set(anti.clientId,anti);
 const vault=vaultClients({legacyHub,vaultEnabled,vaultChatgptRedirectUri,vaultAntigravityRedirectUri,vaultProposeEnabled,vaultClaudeProposeEnabled,vaultClaudeEnabled,vaultRelayEnabled,vaultAntigravityAppEnabled,vaultAntigravityRemoteEnabled,vaultClaudeCodeEnabled});
 if(vault.length&&(!secure||chatgptRefreshEnabled||permitted.some(s=>s!=='mcp:read')))throw Error('Vault read-only isolation required');
 for(const v of vault){if(clients.has(v.clientId)||v.clientId===introspectionClientId||v.redirectUri===redirectUri)throw Error('Duplicate vault client');clients.set(v.clientId,v);}
 const resourceFor=id=>clients.get(id)?.resource||resource;
 if(typeof chatgptRefreshEnabled!=='boolean'||chatgptRefreshEnabled&&(!cloud||!secure||permitted.some(s=>s!=='mcp:read')))throw Error('Explicit read-only cloud refresh required');
 // Per-client refresh policy. Legacy chatgptRefreshEnabled keeps its 24 h
 // Sandbox behaviour. Non-Hub loopback clients never receive a refresh token.
 const refreshPolicy=parseRefreshClients(refreshClients,clients,legacyHub?.vaultResource??null);
 // Home: opt-in per reader (D8). Same read-only and bound checks; proposers are refused there.
 const homeReaders=new Set([homeClient?.clientId,claude?.clientId,antigravity?.clientId].filter(Boolean));
 if(homeSessionRefresh!==undefined){
  if(Object.keys(homeSessionRefresh).some(id=>!homeReaders.has(id)))throw Error('Home session refresh only for Home readers');
  for(const [id,p] of parseRefreshClients(homeSessionRefresh,clients))refreshPolicy.set(id,p);
 }
 if(homeMemoryRefresh)for(const id of homeMemory.keys())refreshPolicy.set(id,HOME_MEMORY_SESSION);
 if(refreshPolicy.size&&!secure)throw Error('Refresh policy requires HTTPS');
 for(const [id,pol] of refreshPolicy.entries()){
  const cl=clients.get(id);
  if(id===clientId||(!pol.allowHubRelay&&!cl.redirectUri.startsWith('https://')))throw Error('Refresh only for HTTPS cloud clients');
 }
 if(chatgptRefreshEnabled){if(refreshPolicy.has(cloud.clientId))throw Error('Duplicate refresh policy');refreshPolicy.set(cloud.clientId,Object.freeze({chainSeconds:REFRESH_CHAIN_SECONDS,idleSeconds:REFRESH_CHAIN_SECONDS,requireOfflineAccess:true}));}
 if(passkeys!==null&&(typeof passkeys?.authenticate!=='function'||!secure))throw Error('Passkeys require HTTPS');
 if(!Number.isSafeInteger(consentReauthSeconds)||consentReauthSeconds<0||consentReauthSeconds>600)throw Error('Invalid consent window');
 const offlineAllowed=c=>refreshPolicy.has(c.clientId);
 const homeRefresh=cid=>homeReaders.has(cid)||homeMemory.has(cid);
 const refreshWindow=p=>p.rolling?p.idleSeconds:p.chainSeconds;
 const allowedOidc=(c,s)=>s==='openid'||s==='offline_access'&&offlineAllowed(c);
 const interactionCsp=c=>"default-src 'none'; style-src 'unsafe-inline'; form-action 'self' "+new URL(c.redirectUri).origin+"; frame-ancestors 'none'; base-uri 'none'";
 const Adapter=createOidcAdapter({pool,encryptionKey,protectGrantRevocation:secure,replayError:()=>new errors.InvalidGrant('Authorization already consumed')});
 const consentStore=new Adapter('RefreshConsent');
 const documentConsentStore=documentary?new Adapter('HomeDocumentConsent'):null;
 const enrollmentStore=homeConnectorOrigin&&homeReaders.size&&typeof passkeys?.register==='function'&&typeof passkeys?.list==='function'
   ?new Adapter('HomePasskeyEnrollment'):null;
 const canEnroll=(d,c)=>enrollmentStore&&d.prompt.name==='login'&&homeReaders.has(c.clientId);
 const loginResult={login:{accountId:account,amr:secure?['pwd','otp']:['pwd']}};
const documentPolicy=cid=>homeMemory.has(cid)?consentNow(proposers.get(homeMemory.get(cid).proposeId).consent):proposers.has(cid)?consentNow(proposers.get(cid).consent):cid===homeClient?.clientId?consentNow(homeDocumentConsent):cid===claude?.clientId?consentNow(homeClaudeConsent):cid===antigravity?.clientId?consentNow(homeAntigravityConsent):undefined;
 async function hasDocumentConsent(grantId,cid){
  if(!documentConsentStore)return true;
  const policy=documentPolicy(cid);
  if(!policy||typeof grantId!=='string'||!grantId)return false;
  const evidence=await documentConsentStore.find(grantId);
  if(evidence?.grantId!==grantId||evidence.policy!==policy)return false;
  if(Object.hasOwn(evidence,'clientId'))return evidence.clientId===cid;
  // Earlier Home releases stored the grant ID and a policy specific to each reader.
  // The provider checks the grant owner. Missing client IDs are only valid for those readers.
  return [homeClient,claude,antigravity].some(reader=>reader?.clientId===cid);
 }
 async function hasValidRefreshConsent(grantId,cid){
  if(typeof grantId!=='string'||!grantId)return false;
  const c=clients.get(cid),p=refreshPolicy.get(cid);
  if(!c||!p)return false;
  const proof=await consentStore.find(grantId);
  if(!proof||proof.grantId!==grantId||proof.clientId!==cid||proof.audience!==resourceFor(cid))return false;
  if(JSON.stringify(proof.scopes)!==JSON.stringify([...c.scopes].sort()))return false;
  if(proof.policyHash!==refreshPolicyHash(c,p))return false;
  if(!homeRefresh(cid))return true;
  if(p.rolling)return proof.issuer===issuer&&await hasDocumentConsent(grantId,cid);
  return matchesHomeRefreshConsent(proof,{issuer,chainSeconds:p.chainSeconds})&&await hasDocumentConsent(grantId,cid);
 }
 const clientPolicy=(_ctx,client,t)=>client.clientId===introspectionClientId&&clients.has(t.clientId)&&t.aud===resourceFor(t.clientId);
 const allowedPolicy=documentConsentStore?async(ctx,client,t)=>clientPolicy(ctx,client,t)&&await hasDocumentConsent(t.grantId,t.clientId):clientPolicy;
 const provider=new Provider(issuer,{
  ...(ui?{renderError:async(ctx,out)=>{
   if(ctx.oidc.route==='token'){
    ctx.type='json';
    ctx.body={error:out.error};
    return;
   }
   const invalidClient=out.error==='invalid_client';
   const message=invalidClient
    ? uiText("Ask the owner to enable this client with the exact callback URL, then restart the connection from your app.","Demandez au propriétaire d’activer ce client avec l’adresse de retour exacte, puis relancez la connexion depuis votre application.")
    : uiText("Restart the connection from the app that initiated it.","Relancez la connexion depuis l’application qui l’a initiée.");
   ctx.type='html';
   ctx.set({...baseHeaders,'Content-Security-Policy':UI_CSP});
   ctx.body=authPage({title:uiText("Authorization unavailable","Autorisation indisponible"),body:`<h1>${uiText("Authorization unavailable","Autorisation indisponible")}</h1><p>`+message+'</p><span class="err-code">'+esc(out.error)+'</span>'});
  }}:{}),
  adapter:Adapter,jwks,
  clients:[
   ...[...clients.values()].map(c=>({client_id:c.clientId,redirect_uris:[c.redirectUri],response_types:['code'],grant_types:offlineAllowed(c)?['authorization_code','refresh_token']:['authorization_code'],token_endpoint_auth_method:'none'})),
   {client_id:introspectionClientId,client_secret:introspectionClientSecret,redirect_uris:[],response_types:[],grant_types:[],token_endpoint_auth_method:'client_secret_basic'}
  ],
  pkce:{required:()=>true},scopes:refreshPolicy.size?['openid','offline_access']:['openid'],
  loadExistingGrant:async ctx=>{
   const cid=ctx.oidc.client.clientId;
   const grantId=ctx.oidc.result?.consent?.grantId||ctx.oidc.session?.grantIdFor(cid);
   if(!grantId)return undefined;
   const grant=await ctx.oidc.provider.Grant.find(grantId);
if(!grant||grant.isExpired||grant.clientId!==cid||!await hasDocumentConsent(grantId,cid))return undefined;
   const p=refreshPolicy.get(cid);
   if(p&&(!p.requireOfflineAccess||String(ctx.oidc.params?.scope||'').split(/\s+/).includes('offline_access'))){
    if(!await hasValidRefreshConsent(grantId,cid))return undefined;
   }
   return grant;
  },
  ...(refreshPolicy.size?{rotateRefreshToken:async ctx=>{
   const rt=ctx.oidc.entities.RefreshToken;
   if(!rt||!await hasValidRefreshConsent(rt.grantId,rt.clientId))throw new errors.InvalidGrant('Persistent session consent required');
   const p=refreshPolicy.get(rt.clientId);
   if(p.rolling){
    // Extend the grant and its proofs together with the rotating refresh token.
    // The adapter rejects these writes if the owner concurrently revokes the grant.
    const [proof,document]=await Promise.all([consentStore.find(rt.grantId),documentConsentStore?.find(rt.grantId)]);
    if(!proof||documentConsentStore&&!document)throw new errors.InvalidGrant('Persistent session consent required');
    await consentStore.upsert(rt.grantId,proof,p.idleSeconds);
    if(document)await documentConsentStore.upsert(rt.grantId,document,p.idleSeconds);
    const grant=ctx.oidc.entities.Grant;
    grant.exp=undefined;
    grant.expiresIn=p.idleSeconds;
    await grant.save();
   }
   return true;
  },revokeGrantPolicy:()=>true,expiresWithSession:async(_ctx,source)=>
   !source.scopes.has('offline_access')&&!(refreshPolicy.get(source.clientId)?.rolling&&await hasValidRefreshConsent(source.grantId,source.clientId)),
  issueRefreshToken:async(_ctx,c,source)=>{
   const p=refreshPolicy.get(c.clientId);
   if(!p||!c.grantTypeAllowed('refresh_token'))return false;
   const hasOffline=source.scopes.has('offline_access');
   if(p.requireOfflineAccess&&!hasOffline)return false;
   const ok=await hasValidRefreshConsent(source.grantId,c.clientId);
   if(!ok)return false;
   return true;
  }}:{}),
  findAccount:async(_ctx,id)=>id===account?{accountId:account,claims:async()=>({sub:account})}:undefined,
  ttl:{AuthorizationCode:60,AccessToken:900,IdToken:900,Interaction:600,Session:1800,
   Grant:refreshPolicy.size?(_ctx,_grant,c)=>refreshPolicy.get(c?.clientId)?.chainSeconds??3600:3600,
   ...(refreshPolicy.size?{RefreshToken:(_ctx,t)=>policyRefreshTtl(refreshPolicy.get(t.clientId),t)}:{})},
  features:{
   devInteractions:{enabled:false},registration:{enabled:false},
   introspection:{enabled:homeConnectorOrigin===undefined,allowedPolicy},
   revocation:{enabled:homeConnectorOrigin===undefined,allowedPolicy:(_ctx,client,t)=>clients.has(client.clientId)&&t.clientId===client.clientId&&(t.aud===resourceFor(client.clientId)||offlineAllowed(client)&&t.kind==='RefreshToken'&&exactResource(t.resource,resourceFor(client.clientId)))},
   // M3: a client that omits `resource` gets its own single audience, both at
   // /auth and at /token (granted resource reused). Never another resource.
   resourceIndicators:{enabled:true,defaultResource:(_ctx,client)=>resourceFor(client?.clientId),useGrantedResource:()=>true,getResourceServerInfo:(_ctx,ind,client)=>{
    const c=clients.get(client?.clientId);
    if(!c||ind!==resourceFor(client.clientId))throw new errors.InvalidTarget('Unknown resource or client');
    return {scope:c.scopes.join(' '),audience:ind,accessTokenTTL:900,accessTokenFormat:'opaque'};
   }}
  },
  cookies:{keys:[cookieKey],...(secure?{short:{secure:true},long:{secure:true}}:{})},interactions:{url:(_ctx,i)=>'/interaction/'+i.uid}
 });
 if(homeConnectorOrigin!==undefined){
  const exchange=(ctx,outcome)=>{
   const clientId=ctx.oidc.client?.clientId;
   const grantType=ctx.oidc.params?.grant_type;
   if(!homeRefresh(clientId)||!['authorization_code','refresh_token'].includes(grantType))return;
   console.info('NOMADE OAuth exchange',JSON.stringify({clientId,grantType,outcome,
    ...(outcome==='success'?{refreshIssued:typeof ctx.body?.refresh_token==='string'}:{status:ctx.status})}));
  };
  provider.on('grant.success',ctx=>exchange(ctx,'success'));
  provider.on('grant.error',ctx=>exchange(ctx,'rejected'));
  provider.on('server_error',ctx=>{if(ctx.oidc.route==='token')exchange(ctx,'unavailable');});
 }
 if(secure&&!home)provider.proxy=true;
 const callbackHandler=provider.callback();
 const csrf=(uid,prompt,id)=>createHmac('sha256',csrfKey).update(JSON.stringify([uid,prompt,id])).digest('hex');
 const days=n=>Math.max(1,Math.round(n/86400));
 const offlineText=c=>{const p=refreshPolicy.get(c.clientId);return p.chainSeconds===REFRESH_CHAIN_SECONDS&&p.idleSeconds===REFRESH_CHAIN_SECONDS?` — ${uiText("read access can renew without signing in again, for up to 24 hours","renouvellement de la lecture sans nouvelle connexion, limité à 24 h")}`:uiText(" — renewal is limited to "," — renouvellement de la lecture sans nouvelle connexion, limité à ")+days(p.chainSeconds)+` ${uiText("days, ending after","jours, interrompu après")} `+days(p.idleSeconds)+` ${uiText("days of inactivity","jours sans usage")}`;};
 // A consent right after an owner sign-in in the same provider session does
 // not ask for the secret again. CSRF, Origin and Sec-Fetch-Site still apply.
 async function recentLogin(d){
  if(d.prompt.name!=='consent'||consentReauthSeconds===0||d.session?.accountId!==account||typeof d.session.cookie!=='string')return false;
  const sess=await provider.Session.find(d.session.cookie);
  const t=Math.floor(Date.now()/1000);
  return !!sess&&sess.accountId===account&&Number.isSafeInteger(sess.loginTs)&&sess.loginTs<=t&&t-sess.loginTs<=consentReauthSeconds;
 }

 // New visual shell, opt-in (same-origin access assets). Same
 // CSP rules, same forms and field names; only the template and copy change.
 const SCOPE_TEXT=()=>({'mcp:read':uiText("Read approved notes","Lire les notes approuvées"),'mcp:write':uiText("Write (sandbox only)","Écrire (bac à sable uniquement)"),'mcp:handoff':uiText("Relay missions between assistants","Relayer des missions entre agents"),'mcp:propose':uiText("Submit private drafts","Déposer des brouillons privés"),'openid':uiText("Identify you","Vous identifier"),'offline_access':uiText("Stay signed in without asking again","Rester connecté sans vous redemander")});
 const ERR_COPY=()=>({[uiText("Access denied","Accès refusé")]:uiText("This request could not be verified. Restart the connection from the app that initiated it.","Cette demande n'a pas pu être vérifiée. Relancez la connexion depuis l'application qui l'a initiée."),[uiText("Not found","Introuvable")]:uiText("This address does not exist or has expired.","Cette adresse n'existe pas ou n'est plus valide."),[uiText("Interaction denied","Interaction refusée")]:uiText("This authorization has expired or is invalid. Restart the connection from your app.","Cette autorisation a expiré ou n'est plus valide. Relancez la connexion depuis l'application."),[uiText("Permissions denied","Permissions refusées")]:uiText("This assistant cannot request these permissions.","Les permissions demandées ne sont pas autorisées pour cet agent."),[uiText("Origin denied","Origine refusée")]:uiText("The request did not come from this page. Reload it and try again.","La demande ne provient pas de cette page. Rechargez-la puis réessayez."),[uiText("Invalid decision","Décision invalide")]:uiText("Your choice could not be saved. Reload the page.","Votre choix n'a pas pu être pris en compte. Rechargez la page."),[uiText("Too many attempts","Trop de tentatives")]:uiText("Sign-in is paused for a few minutes. Try again later.","Par sécurité, les connexions sont suspendues quelques minutes. Réessayez plus tard."),[uiText("Account denied","Compte refusé")]:uiText("This account is not authorized.","Ce compte n'est pas autorisé."),[uiText("Service unavailable","Service indisponible")]:uiText("NOMADE is temporarily unavailable. Try again shortly.","NOMADE ne peut pas répondre pour le moment. Réessayez dans un instant.")});
 function uiSend(res,status,html,csp="default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",script=null,documentary=false){
  const m=/^<h1>([^<]+)<\/h1>$/.exec(html);
  const body=m?'<h1>'+m[1]+'</h1><p class="muted">'+(ERR_COPY()[m[1]]??uiText("Something went wrong.","Une erreur est survenue."))+'</p>':html;
  res.writeHead(status,{...baseHeaders,'Content-Security-Policy':csp.replace("style-src 'unsafe-inline'","style-src 'self'; img-src 'self'"),'Content-Type':'text/html; charset=utf-8'});
  res.end(authPage({title:uiText("Authorization","Autorisation"),body,banner:documentary?'':`<div class="banner warn" role="note">${uiText("Local test — sample data","Test local — données fictives")}</div>`,nonce:script?.nonce,script:script?.code}));
 }
 const send=ui?uiSend:baseSend; // shadows the module-level template inside the factory only (keeps call sites untouched)
 function render(res,d,requested,status=200,recent=false){
  const c=clients.get(d.params.client_id);
  const login=d.prompt.name==='login';
  const pRef=refreshPolicy.get(c.clientId);
  const scopeList=requested.map(s=>'<li>'+(ui?esc(SCOPE_TEXT()[s]??s)+' <span class="mono xs muted">'+esc(s)+'</span>':esc(s))+(s==='offline_access'&&!pRef?.rolling?offlineText(c):'')+'</li>').join('');
  const token=csrf(d.uid,d.prompt.name,d.params.client_id);
  const nonce=passkeys&&!recent?randomBytes(16).toString('base64url'):null;
  const passkeyBlock=nonce?'<p><button type="button" data-passkey="/interaction/'+esc(d.uid)+'/passkey" data-csrf="'+token+'" data-mode="authenticate">'+(login?uiText("Sign in with a passkey","Se connecter avec une passkey"):uiText("Authorize with a passkey","Autoriser avec une passkey"))+`</button></p><p id="pk-msg" role="status"></p><p><small>${uiText("Fallback:","Ou, en secours :")}</small></p>`:'';
  const secretFields=recent?`<p>${uiText("Owner session verified less than","Session propriétaire vérifiée il y a moins de")} `+Math.ceil(consentReauthSeconds/60)+' min.</p>':`<label>${uiText("Owner secret credential","Identifiant secret propriétaire")}`+(documentConsentStore?'':` ${uiText("for testing","de test")}`)+'<input name="credential" type="password" maxlength="43" autocomplete="off"></label>'+(secure&&login?`<label>${uiText("Security code","Code de sécurité")}<input name="otp" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code"></label>`:'');
  const persistBanner=!login&&pRef&&(!pRef.requireOfflineAccess||requested.includes('offline_access'))?`<p><strong>${uiText("Persistent session","Session persistante")}</strong> `+
    (pRef.rolling?uiText("Access renews automatically and expires after","L’accès se renouvelle automatiquement et expire après")+ ' '+days(pRef.idleSeconds):
    uiText("Automatic renewal for up to","Renouvellement automatique pendant")+ ' '+days(pRef.chainSeconds)+' '+uiText("days, ending after","jours maximum, interrompu après")+' '+days(pRef.idleSeconds))+
    ` ${uiText("days of inactivity. You can revoke access at any time.","jours sans renouvellement. Vous pouvez révoquer l’accès à tout moment.")}</p>`:'';
  const isProposer=proposers.has(c.clientId)||homeMemory.has(c.clientId)&&requested.includes('mcp:propose');
  const clientFamily=homeMemory.get(c.clientId)?.readerId??c.clientId;
  const agentName=[claude?.clientId,PROPOSER_ID.claude].includes(clientFamily)?'Claude':[antigravity?.clientId,PROPOSER_ID.antigravity].includes(clientFamily)?'Antigravity':'ChatGPT Home';
  const autoPublish=evalBool(homeAutoPublish);
  const durable=evalBool(homeDurable);
  const isFixture=evalBool(homeFixture)||homeFixtureOrigin!==undefined;
  const docKind=isFixture?uiText("Test document vault (sample data).","Mémoire documentaire de test (fixtures)."):uiText("Live document vault.","Mémoire documentaire réelle.");
  const readerBanner='<p><strong>'+docKind+`</strong> ${uiText("Allow","Autoriser")} `+agentName+` ${uiText("to read approved NOMADE Home notes","à lire les notes approuvées de NOMADE Home")}`+(isFixture?` ${uiText("(test environment).","(environnement de test).")}`:'.')+'</p>';
  const proposerBanner=`<p><strong>${uiText("Draft submission.","Dépôt de brouillons.")}</strong> ${uiText("Allow","Autoriser")} `+agentName+` ${uiText("to submit encrypted private drafts","à déposer des brouillons privés chiffrés")}`
    +(autoPublish
      ?` ${uiText("within the authorized scope. Compliant reports are applied and published automatically in shared memory","dans le périmètre autorisé. Les rapports conformes sont appliqués et publiés automatiquement dans la mémoire documentaire partagée")}`
      :homeMemory.has(c.clientId)?`. ${uiText("The owner reviews and applies drafts manually","Le propriétaire examine et applique les brouillons manuellement")}`
        :`. ${uiText("The owner reviews and applies drafts manually. This grants no read access, direct vault writes or automatic publication","Aucune lecture, aucune écriture directe dans le coffre ni publication automatique : le propriétaire examine et applique manuellement")}`)
    +(homeMemory.has(c.clientId)?` ${uiText("Direct edits are forbidden","Les modifications directes sont interdites")}`:autoPublish?` ${uiText("This grants no vault read access or direct edits","Aucun accès en lecture au coffre ni modification directe")}`:'')
    +` ${uiText("(you can revoke access at any time).","(révocable à tout moment).")}</p>`
    +((homeMemory.has(c.clientId)||proposers.get(c.clientId)?.projectInit)?` <p>${uiText("Additional permission: propose new projects. Owner policy controls how they are applied.","Autorisation supplémentaire : proposer la création de projets. La politique du propriétaire contrôle l’application.")}</p>`:'');
  const durableBanner=durable
    ?`<p><strong>${uiText("Durable consent (approved scope)","Consentement durable (périmètre approuvé)")}</strong>${uiText(" This authorization remains valid for publications within the approved scope without new consent for each revision"," : cette autorisation est ancrée sur le périmètre approuvé et demeure valide pour les publications conformes sans nouvelle demande manuelle à chaque génération")} ${uiText("(you can revoke access at any time).","(révocable à tout moment).")}</p>`
    :`<p><strong>${uiText("Consent per revision","Consentement par génération")}</strong>${uiText(" This authorization is tied to the current document snapshot. A changed or newly published snapshot requires new owner consent."," : cette autorisation est strictement liée à la génération documentaire actuelle ; toute modification du snapshot ou nouvelle publication exigera un nouveau consentement explicite du propriétaire.")}</p>`;
  const documentBanner=!login&&documentConsentStore?(isProposer?(homeMemory.has(c.clientId)?readerBanner:'')+proposerBanner:readerBanner)+durableBanner:'';
  const csp=interactionCsp(c)+(nonce?"; script-src 'nonce-"+nonce+"'; connect-src 'self'":'');
  const enrollButton=canEnroll(d,c)?` <button name="decision" value="enroll">${uiText("Sign in and add your first passkey","Se connecter et ajouter une première passkey")}</button>`:'';
  send(res,status,'<h1>'+(login?uiText("Owner sign-in","Connexion propriétaire"):uiText("Authorize an assistant","Autoriser un agent"))+'</h1><p>Client : '+esc(c.clientId)+'</p>'+(legacyHub&&c.resource===legacyHub.vaultResource?(c.scopes.includes('mcp:propose')?`<p>${uiText("Submit private drafts without publishing or modifying the local vault.","Dépôt de brouillons privés, sans publication ni modification du coffre local.")}</p>`:c.scopes.includes('mcp:handoff')?`<p>${uiText("Read approved document copies and relay GitHub missions. This grants no local vault access or document writes.","Accès en lecture seule aux copies approuvées de la mémoire documentaire et relais de missions GitHub. Aucun accès au coffre local ni écriture documentaire.")}</p>`:`<p>${uiText("Read approved copies of live documents. This grants no access to the local vault.","Accès en lecture seule aux copies approuvées de la mémoire documentaire réelle. Aucun accès au coffre local.")}</p>`):'')+documentBanner+persistBanner+'<ul>'+scopeList+'</ul>'+passkeyBlock+'<form method="post" action="/interaction/'+esc(d.uid)+'"><input type="hidden" name="csrf" value="'+token+'">'+secretFields+'<button name="decision" value="allow">'+(login?uiText("Sign in","Se connecter"):uiText("Allow these permissions","Autoriser ces permissions"))+'</button>'+enrollButton+` <button name="decision" value="deny" formnovalidate>${uiText("Deny","Refuser")}</button></form>`,csp,nonce?{nonce,code:passkeyClientScript}:null,Boolean(documentConsentStore));
 }
 function renderEnrollment(res,d,c){
  const nonce=randomBytes(16).toString('base64url');
  const path='/interaction/'+esc(d.uid);
  const token=csrf(d.uid,d.prompt.name,c.clientId);
  const html=`<h1>${uiText("Add a passkey to NOMADE Home","Ajouter une passkey à NOMADE Home")}</h1><p>${uiText("Your secret and security code were verified. You can now register a passkey on this device.","Le secret et le code de sécurité ont été vérifiés. Tu peux maintenant utiliser ton appareil pour enregistrer une passkey.")}</p>`
    +'<p><button type="button" data-passkey="'+path+'/enroll" data-csrf="'+token+`" data-mode="register">${uiText("Add passkey","Ajouter la passkey")}</button></p><p id="pk-msg" role="status"></p>`
    +'<form method="post" action="'+path+'"><input type="hidden" name="csrf" value="'+token+`"><button name="decision" value="continue">${uiText("Continue without adding","Continuer sans ajouter")}</button></form>`;
  return send(res,200,html,interactionCsp(c)+"; script-src 'nonce-"+nonce+"'; connect-src 'self'",{nonce,code:passkeyClientScript},Boolean(documentConsentStore));
 }
 // Grants exactly the scopes still missing for this client, never more.
 async function consentGrant(d,c,requested){
  if(d.session?.accountId!==account)return null;
  const detail=d.prompt.details||{},missing=detail.missingOIDCScope||[],claims=detail.missingOIDCClaims||[],resources=Object.entries(detail.missingResourceScopes||{});
  if(!Array.isArray(missing)||missing.some(s=>!allowedOidc(c,s)||!requested.includes(s))||claims.length||resources.some(([r,s])=>r!==resourceFor(c.clientId)||!Array.isArray(s)||s.some(x=>!c.scopes.includes(x)||!requested.includes(x))))return null;
const policy=documentPolicy(c.clientId);
  if(documentConsentStore&&(!policy||!requested.includes(proposers.has(c.clientId)?'mcp:propose':'mcp:read')))return null;
  const pRef=refreshPolicy.get(c.clientId);
  const persistent=Boolean(pRef&&(!pRef.requireOfflineAccess||requested.includes('offline_access')));
  // A persistent session always starts a new grant (new family), never extends an existing one.
  const reuse=!persistent&&d.grantId&&await hasDocumentConsent(d.grantId,c.clientId);
  const grant=reuse?await provider.Grant.find(d.grantId):new provider.Grant({accountId:account,clientId:c.clientId,...(persistent?{expiresIn:refreshWindow(pRef)}:{})});
  if(!grant||grant.accountId!==account||grant.clientId!==c.clientId)return null;
  // A new family receives every requested OIDC scope this client may hold (all shown at consent),
  // otherwise the provider would ask the owner a second time for the scopes of the previous grant.
  const oidc=reuse?missing:[...new Set([...missing,...requested.filter(s=>allowedOidc(c,s))])];
  if(oidc.length)grant.addOIDCScope(oidc.join(' '));
  for(const [r,s] of resources)grant.addResourceScope(r,s.join(' '));
  if(documentConsentStore){
   if(requested.includes('openid'))grant.addOIDCScope('openid');
   const scopes=homeMemory.has(c.clientId)?requested.filter(scope=>c.scopes.includes(scope)):[proposers.has(c.clientId)?'mcp:propose':'mcp:read'];
   grant.addResourceScope(resourceFor(c.clientId),scopes.join(' '));
  }
  const grantId=await grant.save();
  if(documentConsentStore)await documentConsentStore.upsert(grantId,{grantId,clientId:c.clientId,policy},persistent?refreshWindow(pRef):3600);
  if(persistent){
   await consentStore.upsert(grantId,{grantId,clientId:c.clientId,audience:resourceFor(c.clientId),scopes:[...c.scopes].sort(),policyHash:refreshPolicyHash(c,pRef),consentedAt:Math.floor(Date.now()/1000),...(homeRefresh(c.clientId)?{issuer}:{})},refreshWindow(pRef));
  }
  return grantId;
 }
 const sameOrigin=req=>req.headers.origin===issuer&&(!req.headers['sec-fetch-site']||req.headers['sec-fetch-site']==='same-origin');
 async function enrollmentProof(d,c){
  if(!canEnroll(d,c))return null;
  const proof=await enrollmentStore.find(d.uid);
  return proof?.clientId===c.clientId&&!proof.consumed?proof:null;
 }
 async function consumeEnrollment(uid){
  try{await enrollmentStore.consume(uid);return true;}
  catch(e){if(e instanceof errors.InvalidGrant)return false;throw e;}
 }
 async function enrollmentStep(req,res,d,c,step){
  if(req.method!=='POST'||!sameOrigin(req)||!equal(req.headers['x-aimh-csrf'],csrf(d.uid,d.prompt.name,c.clientId)))return json(res,403,{error:'forbidden'});
  const proof=await enrollmentProof(d,c);
  if(!proof)return json(res,403,{error:'forbidden'});
  const body=await readJson(req);
  const binding=d.uid+':'+proof.nonce;
  if(step==='options'){
   if(Object.keys(body).length)return json(res,400,{error:'invalid_request'});
   if((await passkeys.list()).length)return json(res,409,{error:'passkey_already_registered'});
   return json(res,200,await passkeys.registrationOptions(binding));
  }
  if(Object.keys(body).some(k=>k!=='response'&&k!=='label')||!await consumeEnrollment(d.uid))return json(res,403,{error:'forbidden'});
  if(!await passkeys.register(binding,body.response,body.label,{firstOnly:true}))return json(res,401,{error:'passkey_rejected'});
  const redirect=await provider.interactionResult(req,res,loginResult,{mergeWithLastSubmission:false});
  return json(res,200,{redirect});
 }
 async function passkeyStep(req,res,d,c,requested,step){
  if(!passkeys)return json(res,404,{error:'not_found'});
  if(req.method!=='POST'||!sameOrigin(req)||!equal(req.headers['x-aimh-csrf'],csrf(d.uid,d.prompt.name,d.params.client_id)))return json(res,403,{error:'forbidden'});
  const body=await readJson(req);
  const binding=d.uid+':'+d.prompt.name+':'+d.params.client_id;
  if(step==='options'){
   if(Object.keys(body).length)return json(res,400,{error:'invalid_request'});
   const options=await passkeys.authenticationOptions(binding);
   return options?json(res,200,options):json(res,404,{error:'no_passkey'});
  }
  if(Object.keys(body).some(k=>k!=='response'))return json(res,400,{error:'invalid_request'});
  const reservation=await reserveOwnerAttempt(pool,Math.floor(Date.now()/1000),'passkey');
  if(!reservation)return json(res,429,{error:'too_many_attempts'});
  if(!await passkeys.authenticate(binding,body.response))return json(res,401,{error:'passkey_rejected'});
  await refundOwnerAttempt(pool,reservation);
  if(d.prompt.name==='login'){
   const redirect=await provider.interactionResult(req,res,{login:{accountId:account,amr:['webauthn']}},{mergeWithLastSubmission:false});
   return json(res,200,{redirect});
  }
  const grantId=await consentGrant(d,c,requested);
  if(!grantId)return json(res,403,{error:'consent_refused'});
  const redirect=await provider.interactionResult(req,res,{consent:{grantId}},{mergeWithLastSubmission:true});
  return json(res,200,{redirect});
 }
 const server=createServer((req,res)=>withUiLanguage(req,async()=>{
  try{
   if(secure?!acceptRequest(req):(req.socket.remoteAddress!=='127.0.0.1'||req.headers.host!==host))return send(res,403,`<h1>${uiText("Access denied","Accès refusé")}</h1>`);
   if(req.method==='GET'&&req.url?.startsWith('/auth?')){
    const q=new URLSearchParams(req.url.slice(6));
    // OpenID Connect drops offline_access without prompt=consent: a Home client
    // asking for a persistent session always goes through the owner consent screen.
    const cid0=q.getAll('client_id'),scope0=q.getAll('scope');
    if(cid0.length===1&&homeRefresh(cid0[0])&&refreshPolicy.has(cid0[0])&&scope0.length===1&&scope0[0].split(/\s+/).includes('offline_access')&&!q.has('prompt')){
     q.set('prompt','consent');
     req.url='/auth?'+q;
    }
    if(!q.has('scope')&&cid0.length===1&&homeMemory.has(cid0[0])){
     q.set('scope','mcp:read mcp:propose');
     req.url='/auth?'+q;
    }
    if(!q.has('scope')){
     const cid=q.get('client_id');
     if(antigravity&&cid===antigravity.clientId){
      q.set('scope','mcp:read');
      req.url='/auth?'+q;
     }else if(proposers.has(PROPOSER_ID.antigravity)&&cid===PROPOSER_ID.antigravity){
      q.set('scope','mcp:propose');
      req.url='/auth?'+q;
     }
    }
   }
   if(!req.url?.startsWith('/interaction/'))return callbackHandler(req,res);
   const m=/^\/interaction\/([A-Za-z0-9_-]{1,128})(?:\/(passkey|enroll)\/(options|verify))?$/.exec(req.url);
   if(!m)return send(res,404,`<h1>${uiText("Not found","Introuvable")}</h1>`);
   const d=await provider.interactionDetails(req,res);
   const c=clients.get(d.params.client_id);
   if(d.uid!==m[1]||!c||d.params.redirect_uri!==c.redirectUri||!['login','consent'].includes(d.prompt.name))return send(res,403,`<h1>${uiText("Interaction denied","Interaction refusée")}</h1>`);
   const requested=String(d.params.scope||'').split(/\s+/).filter(Boolean);
   if(!requested.length||requested.some(s=>!allowedOidc(c,s)&&!c.scopes.includes(s)))return send(res,403,`<h1>${uiText("Permissions denied","Permissions refusées")}</h1>`);
   if(m[2]==='passkey')return await passkeyStep(req,res,d,c,requested,m[3]);
   if(m[2]==='enroll')return await enrollmentStep(req,res,d,c,m[3]);
   const recent=await recentLogin(d);
   if(req.method==='GET')return render(res,d,requested,200,recent);
   if(req.method!=='POST'||!sameOrigin(req))return send(res,403,`<h1>${uiText("Origin denied","Origine refusée")}</h1>`);
   const f=await readForm(req);
   if(!equal(f.get('csrf'),csrf(d.uid,d.prompt.name,d.params.client_id)))return send(res,403,`<h1>${uiText("Interaction denied","Interaction refusée")}</h1>`);
   const decision=f.get('decision');
   if(decision==='deny')return provider.interactionFinished(req,res,{error:'access_denied',error_description:'Owner declined'},{mergeWithLastSubmission:false});
   if(decision==='continue'){
    if(!await enrollmentProof(d,c)||!await consumeEnrollment(d.uid))return send(res,403,`<h1>${uiText("Interaction denied","Interaction refusée")}</h1>`);
    return await provider.interactionFinished(req,res,loginResult,{mergeWithLastSubmission:false});
   }
   const enroll=decision==='enroll'&&canEnroll(d,c);
   if(decision!=='allow'&&!enroll)return send(res,400,`<h1>${uiText("Invalid decision","Décision invalide")}</h1>`);
   // In a recent session the secret is optional; if sent, it is still checked.
   if(!recent||f.getAll('credential').length||f.getAll('otp').length){
    // Reserved before any comparison, refunded only after full success.
    const reservation=await reserveOwnerAttempt(pool,Math.floor(Date.now()/1000),'oauth');
    if(!reservation)return send(res,429,`<h1>${uiText("Too many attempts","Trop de tentatives")}</h1>`);
    if(!token.test(f.get('credential')||'')||!equal(hash(f.get('credential')),ownerCredentialHash))return render(res,d,requested,401);
    if(secure&&d.prompt.name==='login'&&!await secondFactor(f.get('otp')))return render(res,d,requested,401);
    await refundOwnerAttempt(pool,reservation);
   }
   if(enroll){
    if((await passkeys.list()).length)return send(res,409,`<h1>${uiText("A passkey is already registered","Une passkey est déjà enregistrée")}</h1>`);
    await enrollmentStore.upsert(d.uid,{clientId:c.clientId,nonce:randomBytes(32).toString('base64url')},120);
    return renderEnrollment(res,d,c);
   }
   if(d.prompt.name==='login')return await provider.interactionFinished(req,res,loginResult,{mergeWithLastSubmission:false});
   if(d.session?.accountId!==account)return send(res,403,`<h1>${uiText("Account denied","Compte refusé")}</h1>`);
   const grantId=await consentGrant(d,c,requested);
   if(!grantId)return send(res,403,`<h1>${uiText("Permissions denied","Permissions refusées")}</h1>`);
   return provider.interactionFinished(req,res,{consent:{grantId}},{mergeWithLastSubmission:true});
  }catch{if(!res.headersSent&&!res.destroyed)send(res,503,`<h1>${uiText("Service unavailable","Service indisponible")}</h1>`);else res.destroy();}
 },ui?'en':'fr'));
 server.requestTimeout=15000;server.headersTimeout=10000;server.maxHeadersCount=50;
 const introspect=makeInternalIntrospector({provider,clientId:introspectionClientId,clientSecret:introspectionClientSecret,resource,account,allowedPolicy,extraResources:proposers.size?[home.proposeResource]:[]});
 const vaultIntrospect=vault.length?makeInternalIntrospector({provider,clientId:introspectionClientId,clientSecret:introspectionClientSecret,resource:hub().vaultResource,account,allowedPolicy}):null;
 return {server,issuer,introspect,vaultIntrospect,listen:()=>{if(secure)throw Error('Use unified HTTPS server');return new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});}};
}
