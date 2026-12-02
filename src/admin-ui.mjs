import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {passkeyClientScript} from './owner-passkeys.mjs';

// Static assets and HTML templates of the owner web UI. No external request,
// no font or script from another origin. Assets are read once at startup from
// the repository (ui/), never from a request-controlled path.
const files=Object.freeze({
 '/admin/ui/app.css':['app.css','text/css; charset=utf-8'],
 '/admin/ui/app.js':['app.js','text/javascript; charset=utf-8'],
 '/admin/ui/assets/nomade-symbol.png':['assets/nomade-symbol.png','image/png'],
 '/admin/ui/assets/nomade-wordmark.png':['assets/nomade-wordmark.png','image/png'],
 '/admin/ui/assets/nomade-access-logo.png':['assets/nomade-access-logo.png','image/png']
});
export const UI_PATHS=Object.freeze(Object.keys(files));
export const ADMIN_API_PATHS=Object.freeze(['overview','projects','tree','agents','activity','system','proposals','passkeys','note','propose','revoke-agent'].map(n=>'/admin/api/'+n));
export function loadUiAssets(dir=new URL('../ui/',import.meta.url)){
 const map=new Map();
 for(const [url,[file,type]] of Object.entries(files)){
  const body=readFileSync(new URL(file,dir));
  map.set(url,Object.freeze({body,type,etag:'"'+createHash('sha256').update(body).digest('hex').slice(0,32)+'"'}));
 }
 return map;
}
export const UI_CSP="default-src 'none'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
export const uiCsp=nonce=>UI_CSP+"; script-src 'self'"+(nonce?" 'nonce-"+nonce+"'":'');

const head=title=>'<!doctype html><html lang="fr" data-theme="auto"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>'+title+'</title><link rel="stylesheet" href="/admin/ui/app.css"></head>';
// Wrapper used for login, setup and error pages (server rendered, optional nonced script).
export function authPage({title='NOMADE',body,banner='',nonce=null,script=''}){
 return head(title+' — NOMADE')+'<body><div class="stage page"><main class="auth" id="main"><div class="access-logo"><img class="logo-access" src="/admin/ui/assets/nomade-access-logo.png" alt="NOMADE" width="240" height="30"><p class="access-slogan">Your memory. Your infrastructure. Any AI.</p></div><div class="access-body">'+banner+body+'</div><footer class="access-footer">NOMADE · Accès sécurisé</footer></main></div>'+(nonce&&script?'<script nonce="'+nonce+'">'+script+'</script>':'')+'</body></html>';
}
export function shellPage({csrf,nonce,envLabel,hasPasskeys}){
 const nav='<ul id="nav"></ul>';
 return head('NOMADE')+'<body><meta name="csrf" content="'+csrf+'"><a class="skip" href="#main">Aller au contenu</a><div class="app">'+
 '<aside class="side" id="side" aria-label="Navigation principale"><a class="brand" href="#/dashboard" aria-label="NOMADE, accueil"><img class="logo-sym" src="/admin/ui/assets/nomade-symbol.png" alt="" width="32" height="27"><span>NOMADE</span></a>'+
 '<div class="env" role="note" id="env"><span class="dot"></span><span>'+envLabel+'</span></div><nav class="nav" aria-label="Rubriques">'+nav+'</nav>'+
 '<div class="side-foot"><form method="post" action="/admin/logout"><input type="hidden" name="csrf" value="'+csrf+'"><button class="btn ghost u30">Se déconnecter</button></form></div></aside><div class="scrim" id="scrim"></div>'+
 '<div class="main"><header class="top"><button class="btn icon ghost menu-btn" id="menu" aria-label="Ouvrir la navigation" aria-controls="side" aria-expanded="false"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg></button>'+
 '<button class="search" id="open-pal" aria-label="Rechercher ou aller à (Ctrl K)"><span>Rechercher ou aller à…</span><kbd class="kbd">Ctrl K</kbd></button><div class="top-actions"><button class="btn icon ghost" id="theme" aria-label="Changer de thème"></button></div></header>'+
 '<main id="main" tabindex="-1"><div class="view" id="view"></div></main></div></div>'+
 '<dialog id="pal" class="pal" aria-label="Palette de commandes"><input id="pal-q" type="text" role="combobox" aria-expanded="true" aria-controls="pal-list" placeholder="Aller à une rubrique ou une note…" autocomplete="off"><ul id="pal-list" role="listbox"></ul></dialog>'+
 '<div class="toast-wrap" id="toasts" aria-live="polite"></div>'+
 (hasPasskeys?'<script nonce="'+nonce+'">window.nomadeBindPasskeys=()=>{'+passkeyClientScript+'};</script>':'')+
 '<script src="/admin/ui/app.js"></script></body></html>';
}
