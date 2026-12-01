// Route classification shared by every NOMADE entry point (Home and the legacy
// preproduction server). Pure function: no listener, no configuration.
import {UI_PATHS,ADMIN_API_PATHS} from './admin-ui.mjs';

export function selectRoute(url,{homePasskeyEnrollment=false}={}){
 if(typeof url!=='string'||!url.startsWith('/')||url.startsWith('//')||url.includes('#')||url.includes('\\')||url.length>8192)return null;
 const p=url.split('?')[0];
 if(homePasskeyEnrollment&&/^\/interaction\/[A-Za-z0-9_-]{1,128}\/enroll\/(?:options|verify)$/.test(url))return 'authorization';
 if(['/admin','/admin/login','/admin/logout','/admin/login/passkey/options','/admin/login/passkey/verify','/admin/passkeys/options','/admin/passkeys/verify','/admin/passkeys/revoke',...UI_PATHS,...ADMIN_API_PATHS].includes(p))return 'admin';
 if(['/health','/mcp','/.well-known/oauth-protected-resource','/.well-known/oauth-protected-resource/mcp'].includes(p)||/^\/api\/tools\/[a-z_]+$/.test(p))return 'gateway';
 if(['/auth','/token','/token/introspection','/token/revocation','/jwks','/.well-known/openid-configuration','/.well-known/oauth-authorization-server','/session/end','/session/end/confirm'].includes(p)||/^\/(?:interaction|auth)\/[A-Za-z0-9_-]{1,128}$/.test(p)||/^\/interaction\/[A-Za-z0-9_-]{1,128}\/passkey\/(?:options|verify)$/.test(p))return 'authorization';
 return null;
}
