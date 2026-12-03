import {makeLocalAdminConsole} from './local-admin-console.mjs';
import {makeAdminApi} from './admin-api.mjs';
import {makeAdminGrantStatus,makeAdminGrantRevoker} from './admin-grant-status.mjs';
import {ADMIN_API_PATHS,UI_PATHS,loadUiAssets} from './admin-ui.mjs';
import {uiLanguageRequest} from './ui-language.mjs';
import {makeCommunityUpdates} from './community-updates.mjs';

// Owner web UI on the real NOMADE Home connector (opt-in: config.adminUi).
//
// - Same owner session machinery as the preprod console (secret + code or
//   passkey, CSRF, strict CSP), bound to the Home identity (host, ingress guard).
// - Documents and project map come from `source`, three functions evaluated on
//   EVERY request, so the UI always shows the documentary generation currently
//   served (including after a controlled refresh / automatic publication).
// - Read-only toward the vault. The UI has no deposit path on Home: deposits
//   require an agent OAuth grant that the owner consented to, and the UI must
//   not invent one. `propose` is disabled with an explicit reason.
const base=['/','/admin','/admin/login','/admin/logout','/admin/setup','/admin/setup/account','/admin/setup/totp','/admin/setup/complete'];

// The owner console is served ONLY on its own loopback listener (privatePort), meant to
// be published on the private network (e.g. `tailscale serve --tcp <port> tcp://127.0.0.1:<port>`),
// never on the public MCP listener (AUD-01). Same TLS identity and WebAuthn RP ID as the
// connector; the console origin carries the private port.
const RESERVED_PORTS=new Set([443,18445,18446]);
export function validateAdminUiConfig(adminUi,{ownerCredentialHash,hasDocumentary}){
 if(adminUi===undefined)return null;
 if(!adminUi||typeof adminUi!=='object'||Array.isArray(adminUi)||Object.keys(adminUi).sort().join()!=='adminTokenHash,enabled,privatePort'||adminUi.enabled!==true||!/^[a-f0-9]{64}$/.test(adminUi.adminTokenHash)
  ||!Number.isSafeInteger(adminUi.privatePort)||adminUi.privatePort<1024||adminUi.privatePort>65535||RESERVED_PORTS.has(adminUi.privatePort))throw Error('Invalid Home admin UI configuration (enabled, adminTokenHash, privatePort)');
 if(adminUi.adminTokenHash===ownerCredentialHash)throw Error('Home admin credential must differ from the OAuth owner credential');
 if(!hasDocumentary)throw Error('Home admin UI requires a pinned documentary profile');
 return Object.freeze({adminTokenHash:adminUi.adminTokenHash,privatePort:adminUi.privatePort});
}

// Identity of the private console listener: same host name and RP ID, origin with the private port.
export function homeAdminIdentity(identity,privatePort){
 if(!identity?.rpID||!Number.isSafeInteger(privatePort))throw Error('Home identity and private port required');
 const host=identity.rpID+':'+privatePort;
 return Object.freeze({rpID:identity.rpID,port:privatePort,host,origin:'https://'+host});
}

export function buildHomeAdmin({pool,identity,acceptRequest,secondFactor,passkeys=null,adminTokenHash,source,clients=[],assets=loadUiAssets(),clock,ownerTotpKey=null,publicOrigin=null,encryptionKey=null,agentMemory=null,updates=makeCommunityUpdates()}){
 if(!identity?.host||typeof source?.reader!=='function'||typeof source?.projectMap!=='function')throw Error('Home identity and live documentary source required');
 const api=makeAdminApi({pool,reader:source.reader,projectMap:source.projectMap,proposals:null,proposalsPolicy:'home_requires_agent_grant',generation:source.generation??null,clients,environment:'home',publicOrigin,agentMemory,grantStatus:encryptionKey?makeAdminGrantStatus({pool,encryptionKey,...(clock?{clock}:{})}):null,grantRevoke:encryptionKey?makeAdminGrantRevoker({pool,encryptionKey,...(clock?{clock}:{})}):null});
 const console_=makeLocalAdminConsole({pool,adminTokenHash,port:identity.port,secure:true,acceptRequest,secondFactor,passkeys,ui:{api,assets,updates},publicHost:identity.host,environmentLabel:null,ownerTotpKey,...(clock?{clock}:{})});
 const handler=console_.server.listeners('request')[0];
 const routes=new Set([...base,...UI_PATHS,...ADMIN_API_PATHS,...(passkeys?['/admin/passkeys/options','/admin/passkeys/verify','/admin/passkeys/revoke','/admin/login/passkey/options','/admin/login/passkey/verify']:[])]);
 return Object.freeze({
  // Exact paths only. Query strings are limited to setup and the language selector.
  handles:url=>typeof url==='string'&&routes.has(url.split('?',1)[0]),
  handle(req,res){
   const path=req.url.split('?',1)[0];
   if(req.url.includes('?')&&!(req.method==='GET'&&path==='/admin/setup')&&!uiLanguageRequest(req)){res.writeHead(400,{'Cache-Control':'no-store','Content-Type':'application/json'});return res.end('{"error":"Request refused"}');}
   return handler(req,res);
  },
  api
 });
}
