import {uiLanguage,uiText} from './ui-language.mjs';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {passkeyClientScript} from './owner-passkeys.mjs';

// Static assets and HTML templates of the owner web UI. No external request,
// no font or script from another origin. Assets are read once at startup from
// the repository (ui/), never from a request-controlled path.
const files=Object.freeze({
 '/admin/ui/app.css':['app.css','text/css; charset=utf-8'],
 '/admin/ui/app.js':['app.js','text/javascript; charset=utf-8'],
 '/admin/ui/assets/nomade-symbol.png':['assets/nomade-symbol.png','image/png'],
 '/admin/ui/assets/nomade-wordmark.png':['assets/nomade-wordmark.png','image/png'],
 '/admin/ui/assets/nomade-access-logo.png':['assets/nomade-access-logo.png','image/png'],
 '/admin/ui/assets/provider-chatgpt.png':['assets/provider-chatgpt.png','image/png'],
 '/admin/ui/assets/nomade-chatgpt.png':['assets/nomade-chatgpt.png','image/png'],
 '/admin/ui/assets/nomade-chatgpt-plugin.json':['../plugins/chatgpt/plugin.json','application/json; charset=utf-8'],
 '/admin/ui/assets/nomade-chatgpt-mcp.json':['../plugins/chatgpt/connector.template.json','application/json; charset=utf-8'],
 '/admin/ui/assets/nomade-chatgpt-skill.md':['../plugins/chatgpt/skills/nomade-memory/SKILL.md','text/plain; charset=utf-8'],
 '/admin/ui/assets/provider-claude.svg':['assets/provider-claude.svg','image/svg+xml'],
 '/admin/ui/assets/provider-antigravity.svg':['assets/provider-antigravity.svg','image/svg+xml']
});
export const ACCESS_UI_PATHS=Object.freeze(['/admin/ui/app.css','/admin/ui/assets/nomade-access-logo.png']);
export const UI_PATHS=Object.freeze(Object.keys(files));
export const ADMIN_API_PATHS=Object.freeze(['overview','projects','tree','agents','activity','system','updates','check-updates','install-update','proposals','passkeys','note','propose','revoke-agent','agent-memory'].map(n=>'/admin/api/'+n));
const fingerprint=body=>createHash('sha256').update(body).digest('hex').slice(0,32);
export function loadUiAssets(dir=new URL('../ui/',import.meta.url), paths=UI_PATHS){
 const map=new Map();
 for(const url of paths){
  const [file,type]=files[url];
  const body=readFileSync(new URL(file,dir));
  const etag='"'+fingerprint(body)+'"';
  const encoded=type.startsWith('text/')||type==='image/svg+xml'?gzipSync(body):null;
  map.set(url,Object.freeze({body,type,etag,gzip:encoded&&encoded.length<body.length?{body:encoded,etag:'"'+fingerprint(encoded)+'"'}:null}));
 }
 return map;
}
function acceptsGzip(value=''){
 let wildcard=false;
 for(const entry of value.toLowerCase().split(',')){
  const [encoding,...parameters]=entry.trim().split(';').map(part=>part.trim());
  const quality=parameters.find(part=>part.startsWith('q='))?.slice(2)??'1';
  const allowed=Number(quality)>0&&Number(quality)<=1;
  if(encoding==='gzip')return allowed;
  if(encoding==='*')wildcard=allowed;
 }
 return wildcard;
}
export function serveUiAsset(req,res,asset,headers={}){
 const gzip=asset.gzip&&acceptsGzip(req.headers['accept-encoding']);
 const variant=gzip?asset.gzip:asset;
 const responseHeaders={...headers,'Cache-Control':'no-cache','Content-Type':asset.type,'X-Content-Type-Options':'nosniff',ETag:variant.etag};
 if(asset.gzip)responseHeaders.Vary='Accept-Encoding';
 if(req.headers['if-none-match']?.split(',').some(tag=>tag.trim()==='*'||tag.trim().replace(/^W\//,'')===variant.etag)){
  res.writeHead(304,responseHeaders);
  return res.end();
 }
 if(gzip)responseHeaders['Content-Encoding']='gzip';
 res.writeHead(200,{...responseHeaders,'Content-Length':variant.body.length});
 return res.end(req.method==='HEAD'?undefined:variant.body);
}
export const UI_CSP="default-src 'none'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
export const uiCsp=nonce=>UI_CSP+"; script-src 'self'"+(nonce?" 'nonce-"+nonce+"'":'');

const head=title=>'<!doctype html><html lang="'+uiLanguage()+'" data-theme="auto"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>'+title+'</title><link rel="stylesheet" href="/admin/ui/app.css"></head>';
const languageLink=()=>uiLanguage()==='fr'
 ? '<a class="btn ghost sm" href="/admin?lang=en" lang="en" hreflang="en">EN</a>'
 : '<a class="btn ghost sm" href="/admin?lang=fr" lang="fr" hreflang="fr">FR</a>';
// Wrapper used for login, setup and error pages (server rendered, optional nonced script).
export function authPage({title='NOMADE',body,banner='',nonce=null,script='',languageSwitch=false}){
 return head(title+' — NOMADE')+'<body><div class="stage page"><main class="auth" id="main"><div class="access-logo"><img class="logo-access" src="/admin/ui/assets/nomade-access-logo.png" alt="NOMADE" width="240" height="30"><p class="access-slogan">Your memory. Your infrastructure. Any AI.</p></div><div class="access-body">'+banner+body+(languageSwitch?languageLink():'')+`</div><footer class="access-footer">${uiText("NOMADE · Secure access","NOMADE · Accès sécurisé")}</footer></main></div>`+(nonce&&script?'<script nonce="'+nonce+'">'+script+'</script>':'')+'</body></html>';
}
export function shellPage({csrf,nonce,envLabel,hasPasskeys}){
 return head('NOMADE')+'<body><meta name="csrf" content="'+csrf+`"><a class="skip" href="#main">${uiText("Skip to content","Aller au contenu")}</a><div class="desktop">`+
 `<header class="top desktop-bar"><a class="brand" href="#/" aria-label="${uiText("NOMADE desktop","Bureau NOMADE")}"><img class="desktop-logo" src="/admin/ui/assets/nomade-access-logo.png" alt="NOMADE" width="120" height="15"></a>`+
 (envLabel?'<div class="env" role="note" id="env"><span class="dot"></span><span>'+envLabel+'</span></div>':'')+
 `<div class="top-actions">${languageLink()}<button class="btn icon ghost" id="open-pal" aria-label="${uiText("Search or go to (Ctrl K)","Rechercher ou aller à (Ctrl K)")}" title="${uiText("Search (Ctrl K)","Rechercher (Ctrl K)")}"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="10" cy="10" r="6"/><path d="m15 15 5 5"/></svg></button>`+
 `<button class="btn icon ghost" id="theme" aria-label="${uiText("Change theme","Changer de thème")}"></button>`+
 '<form method="post" action="/admin/logout"><input type="hidden" name="csrf" value="'+csrf+`"><button class="btn ghost desktop-logout" aria-label="${uiText("Sign out","Se déconnecter")}" title="${uiText("Sign out","Se déconnecter")}"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M11 4H5v16h6m3-4 4-4-4-4m4 4H9"/></svg></button></form></div></header>`+
 '<nav class="desktop-launcher" id="launcher" aria-label="Applications"><ul id="apps"></ul></nav>'+
 `<main id="main" class="desktop-window" tabindex="-1" aria-labelledby="window-title" hidden><div class="window-bar"><strong id="window-title"></strong><div class="window-actions"><a class="btn icon ghost" href="#/" id="show-desktop" title="${uiText("Show desktop","Afficher le bureau")}" aria-label="${uiText("Show desktop","Afficher le bureau")}">−</a><button class="btn icon ghost" id="resize-window" aria-label="${uiText("Maximize window","Agrandir la fenêtre")}" aria-pressed="false" title="${uiText("Maximize window","Agrandir la fenêtre")}">□</button></div></div><div class="view" id="view"></div></main>`+
 '<nav class="desktop-dock" aria-label="Dock"><ul id="nav"></ul></nav></div>'+
 `<dialog id="pal" class="pal" aria-label="${uiText("Command palette","Palette de commandes")}"><input id="pal-q" type="text" role="combobox" aria-expanded="true" aria-controls="pal-list" placeholder="${uiText("Go to an app or note…","Aller à une rubrique ou une note…")}" autocomplete="off"><ul id="pal-list" role="listbox"></ul></dialog>`+
 '<div class="toast-wrap" id="toasts" aria-live="polite"></div>'+
 (hasPasskeys?'<script nonce="'+nonce+'">window.nomadeBindPasskeys=()=>{'+passkeyClientScript+'};</script>':'')+
 '<script src="/admin/ui/app.js"></script></body></html>';
}
