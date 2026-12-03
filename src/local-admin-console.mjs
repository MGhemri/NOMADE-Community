import {renderInUiLanguage,uiLanguageCookie,uiLanguageRequest,uiText,withUiLanguage} from './ui-language.mjs';
import {createServer} from 'node:http';
import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {readAdminStatus} from './admin-status.mjs';
import {reserveOwnerAttempt,refundOwnerAttempt} from './owner-attempts.mjs';
import {passkeyClientScript} from './owner-passkeys.mjs';
import {authPage,shellPage,serveUiAsset,uiCsp,UI_PATHS,ADMIN_API_PATHS} from './admin-ui.mjs';
import {qrSvg} from './qr-svg.mjs';
import {claimSetupToken,completeSetup,formatTotpUri,getSetupState,markTotpVerified,saveOwnerAccount,verifyOwnerPassword} from './owner-setup.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex');
const tokenPattern=/^[A-Za-z0-9_-]{43}$/;
const csrf=t=>hash('aimh-local-logout:'+t);
const escHtml=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

const headers={'Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",'X-Frame-Options':'DENY','X-Content-Type-Options':'nosniff','Referrer-Policy':'same-origin'};
const css='*{box-sizing:border-box}body{font:16px system-ui;background:#101826;color:#e6edf5;margin:0;padding:40px 20px}main{max-width:900px;margin:auto}header{display:flex;justify-content:space-between;align-items:center;gap:16px}h1{font-size:28px;margin:8px 0}p,small{color:#a8b6c8}section{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:16px;margin:24px 0}article,form.login{background:#1b283a;border:1px solid #33445b;border-radius:12px;padding:20px}strong{display:block;font-size:32px;margin-top:10px}input,button{font:inherit;padding:12px;border-radius:8px;border:1px solid #52657c}input{width:100%;margin:10px 0;background:#101826;color:white}button{background:#b7e3dc;color:#10252c;cursor:pointer}form.login{max-width:420px}';
function page(content,nonce){return '<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>NOMADE — Sandbox</title><style>'+css+'</style><main>'+content+'</main>'+(nonce?'<script nonce="'+nonce+'">'+passkeyClientScript+'</script>':'')+'</html>';}
function send(res,status,html,extra={},nonce=null){res.writeHead(status,{...headers,'Content-Type':'text/html; charset=utf-8',...(nonce?{'Content-Security-Policy':headers['Content-Security-Policy']+"; script-src 'nonce-"+nonce+"'; connect-src 'self'"}:{}),...extra});res.end(page(html,nonce));}
const json=(res,status,body)=>{res.writeHead(status,{...headers,'Content-Type':'application/json'});res.end(JSON.stringify(body));};
async function readJson(req){if(!/^application\/json(?:;.*)?$/i.test(req.headers['content-type']||''))throw Error('Invalid body');let n=0;const chunks=[];for await(const c of req){n+=c.length;if(n>16384)throw Error('Invalid body');chunks.push(c);}const v=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(!v||typeof v!=='object'||Array.isArray(v))throw Error('Invalid body');return v;}
function redirect(res,cookie){res.writeHead(303,{...headers,Location:'/admin','Set-Cookie':cookie});res.end();}
function cookie(token,ttl,secure){return (secure?'__Host-aimh_admin':'aimh_local_admin')+'='+token+(secure?'; Path=/; Secure':'; Path=/admin')+'; HttpOnly; SameSite=Strict; Max-Age='+ttl;}
function session(req,secure){const cookieName=secure?'__Host-aimh_admin':'aimh_local_admin';const matches=(req.headers.cookie||'').split(';').map(s=>s.trim()).filter(s=>s.startsWith(cookieName+'='));if(matches.length!==1)return null;const t=matches[0].slice(cookieName.length+1);return tokenPattern.test(t)?t:null;}
function equal(a,b){return typeof a==='string'&&typeof b==='string'&&a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b));}
async function form(req){
 if(!/^application\/x-www-form-urlencoded(?:;.*)?$/i.test(req.headers['content-type']||''))throw Error('Invalid form');
 let size=0;const chunks=[];for await(const c of req){size+=c.length;if(size>4096)throw Error('Form too large');chunks.push(c);}
 const v=new URLSearchParams(Buffer.concat(chunks).toString('utf8'));return v;
}
const login=()=>`<small>ENVIRONNEMENT LOCAL DE TEST</small><h1>NOMADE</h1><p>Console propriétaire — lecture seule</p><form class="login" method="post" action="/admin/login"><label for="credential">Identifiant secret de démonstration</label><input id="credential" name="credential" type="password" autocomplete="off" required maxlength="43"><button>${uiText("Sign in","Connexion")}</button></form>`;
const labels=()=>({activeAgents:'Agents statiques actifs',pendingCas:uiText("Operations to reconcile","Opérations à réconcilier"),appliedCas:uiText("Confirmed operations","Opérations confirmées"),oauthRecords:`${uiText("OAuth records","Enregistrements OAuth")} actifs`});
// Legacy single-row limiter, kept for compatibility. New code uses owner-attempts.mjs.
export async function limitOwnerAttempts(pool,now){
 const w=Math.floor(now/900),conn=await pool.getConnection();let transaction=false;
 try{
  await conn.beginTransaction();transaction=true;
  await conn.query('INSERT INTO aimh_admin_login_limit(id,window_id,attempts) VALUES(1,?,0) ON DUPLICATE KEY UPDATE id=id',[w]);
  const rows=await conn.query('SELECT window_id,attempts FROM aimh_admin_login_limit WHERE id=1 FOR UPDATE');
  const row=rows[0];if(!row)throw Error('Limiter unavailable');
  const n=Number(row.window_id)===w?Number(row.attempts):0;
  if(!Number.isSafeInteger(n)||n<0)throw Error('Limiter unavailable');
  if(n<5)await conn.query('UPDATE aimh_admin_login_limit SET window_id=?,attempts=? WHERE id=1',[w,n+1]);
  await conn.commit();transaction=false;return n<5;
 }catch(e){if(transaction){try{await conn.rollback();}catch{try{conn.destroy();}catch{}}}throw e;}
 finally{try{await conn.release();}catch{}}
}
// Standalone loopback demo. A real high-entropy owner credential, not a
// password chosen by a human. No public listener, OAuth consent, or mutations.
// Passkey enrollment requires an owner session opened with secret + TOTP less
// than enrollWindow seconds ago. Passkeys are listed and revoked, never deleted.
export function makeLocalAdminConsole({pool,adminTokenHash,port,clock=Date.now,secure=false,acceptRequest,secondFactor,passkeys=null,enrollWindow=600,ui=null,publicHost=null,environmentLabel=undefined,legacyHub=null,ownerTotpKey=null}){
 if(ui!==null&&(typeof ui?.api?.overview!=='function'||!(ui.assets instanceof Map)||UI_PATHS.some(p=>!ui.assets.has(p))))throw Error('Invalid UI configuration');
 const uiOn=ui!==null;
 if(passkeys!==null&&(typeof passkeys?.register!=='function'||!secure))throw Error('Passkeys require HTTPS');
 if(secure&&(typeof acceptRequest!=='function'||typeof secondFactor!=='function'))throw Error('HTTPS guard and second factor required');
 if(!/^[a-f0-9]{64}$/.test(adminTokenHash)||!Number.isInteger(port)||port<1||port>65535||typeof pool?.getConnection!=='function')throw Error('Explicit local admin configuration required');
 const host=secure?(publicHost??(typeof legacyHub?.host==='string'?legacyHub.host:(()=>{throw Error('Explicit public host required');})())):'127.0.0.1:'+port,origin=(secure?'https://':'http://')+host;

 const envLabel=()=>environmentLabel===null?null:environmentLabel??(secure?uiText("Staging sandbox","Préproduction (bac à sable)"):uiText("Local test environment","Environnement local de test"));
 const errCopy=()=>({[uiText("Access denied","Accès refusé")]:[uiText("This request could not be verified. Start again from the sign-in page.","Cette demande n'a pas pu être vérifiée. Reprenez depuis la page de connexion."),'REF-ACCESS'],[uiText("Not found","Introuvable")]:[uiText("This address does not exist or has expired.","Cette adresse n'existe pas ou n'est plus valide."),'REF-NOTFOUND'],[uiText("Origin denied","Origine refusée")]:[uiText("The request did not come from this page. Reload it and try again.","La demande ne provient pas de cette page. Rechargez la page puis réessayez."),'REF-ORIGIN'],[uiText("Too many attempts","Trop de tentatives")]:[uiText("Sign-in is paused for a few minutes. Try again later.","Par sécurité, les connexions sont suspendues quelques minutes. Réessayez plus tard."),'REF-RATE'],[uiText("Method not allowed","Méthode refusée")]:[uiText("This action is not allowed.","Cette action n'est pas permise."),'REF-METHOD'],[uiText("Service unavailable","Service indisponible")]:[uiText("NOMADE is temporarily unavailable. Your data is safe. Try again shortly.","NOMADE ne peut pas répondre pour le moment. Vos données ne sont pas affectées. Réessayez dans un instant."),'REF-UNAVAIL']});
 const bannerHtml=()=>envLabel()?'<div class="banner warn" role="note"><span class="dot"></span><div>'+envLabel()+'</div></div>':'';
 function outUi(res,status,html,extra={},nonce=null,script=''){
  const m=/^<h1>([^<]+)<\/h1>([\s\S]*)$/.exec(html);
  let title=uiText("Sign in","Connexion"),body=html;
  if(m){
   const c=errCopy()[m[1]]??[uiText("Something went wrong.","Une erreur est survenue."),'REF-ERROR'];title=m[1];
   body=m[2]?'<div class="banner bad" role="alert"><div><b>'+m[1]+'.</b> '+c[0]+'</div></div>'+m[2]
    :'<h1>'+m[1]+'</h1><p class="muted">'+c[0]+`</p><a class="btn primary" href="/admin">${uiText("Back to sign-in","Retour à la connexion")}</a><span class="err-code">`+c[1]+'</span>';
  }
  res.writeHead(status,{...headers,'Content-Security-Policy':uiCsp(nonce),'Content-Type':'text/html; charset=utf-8',...extra});
  res.end(authPage({title,body,banner:m&&!m[2]?'':bannerHtml(),nonce,script,languageSwitch:!m&&title===uiText("Sign in","Connexion")&&html.includes('action="/admin/login"')}));
 }
 const out=uiOn?outUi:send;
 const uiLogin=()=>`<h2>${uiText("Welcome to NOMADE","Bienvenue sur NOMADE")}</h2><p class="muted sm">${uiText("Sign in to the owner console for your NOMADE installation.","Connectez-vous à la console propriétaire de votre installation NOMADE.")}</p><form method="post" action="/admin/login"><label>${uiText("Password or secret credential","Mot de passe ou identifiant secret")}<input id="credential" name="credential" type="password" autocomplete="current-password" required maxlength="128"></label>`+(secure?`<label>${uiText("Security code (6-digit TOTP)","Code de sécurité (TOTP 6 chiffres)")}<input name="otp" inputmode="numeric" maxlength="6" autocomplete="one-time-code" required></label>`:'')+`<button class="primary">${uiText("Sign in","Se connecter")}</button></form><p class="xs muted setup-hint">${uiText("Setting up or recovering access? Generate a private one-time link on the server with","Première installation ou récupération ? Générez un lien privé à usage unique sur le serveur avec")} <code>sudo node scripts/nomade-setup-link.mjs</code>.</p>`;
 const setupPaths=['/admin/setup','/admin/setup/account','/admin/setup/totp','/admin/setup/complete'];
 async function renderLogin(res,status,prefixHtml='',extra={}){
  let body=prefixHtml+loginPage(),nonce=null,script='';
  if(uiOn&&passkeys){
   const list=await passkeys.list().catch(()=>[]);
   if(list.length){
    nonce=randomBytes(16).toString('base64url');
    const label=uiText("Sign in with a passkey","Se connecter avec une passkey");
    const pkBtn=`<div class="pk-login"><button type="button" class="primary pk-fingerprint" aria-label="${label}" title="${label}" data-passkey="/admin/login/passkey" data-csrf="login" data-mode="authenticate"><svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M3 12a9 9 0 1 1 18 0M6 12a6 6 0 0 1 12 0c0 3.3-.7 6-1.8 8M9 12a3 3 0 0 1 6 0c0 4.1-1 7-2.4 9M12 12c0 4.3-1.2 6.8-2.8 8.4M6 14c-.1 1.9-.6 3.4-1.4 4.5M9 14c-.2 1.8-.8 3.7-1.6 4.8M21 15a24 24 0 0 1-.9 4.1"/></svg></button><p id="pk-msg" role="status" class="sm muted"></p></div><hr class="sep">`;
    body=prefixHtml+pkBtn+loginPage();
    script=passkeyClientScript;
   }
  }
  return out(res,status,body,extra,nonce,script);
 }
 function renderSetupWizard({st,token,step=null,flash='',passkeyCount=0}){
  const tCsrf=csrf(token);
  const autoStep=!st.hasPassword?1:!st.totpVerified?3:passkeyCount===0?4:6;
  const s=Number.isInteger(step)&&step>=1&&step<=6?step:autoStep;
  const titles=[uiText("Welcome","Bienvenue"),uiText("Account","Compte"),'TOTP','Passkey',uiText("Recovery","Récupération"),uiText("Finish","Finaliser")];
  const done=[true,st.hasPassword,st.totpVerified,passkeyCount>0,true,false];
  const bar=`<ol class="wiz-bar" aria-label="${uiText("Progress","Progression")}">`+titles.map((label,i)=>{const n=i+1;const cls=n===s?'cur':done[i]&&n<s?'done':'';return `<li class="${cls}"${n===s?' aria-current="step"':''}>${label}</li>`;}).join('')+'</ol>';
  const nav=(prev,next,nextLabel=uiText("Continue →","Continuer →"))=>`<div class="wiz-nav">${prev?`<a class="btn ghost" href="/admin/setup?step=${prev}">${uiText("← Back","← Précédent")}</a>`:'<span></span>'}${next?`<a class="btn primary" href="/admin/setup?step=${next}">${nextLabel}</a>`:''}</div>`;
  let body='';
  if(s===1){
   body=`<section class="setup-step"><h3>1. ${uiText("Welcome to NOMADE","Bienvenue dans NOMADE")}</h3><p class="sm muted">${uiText("This wizard sets up owner access with a password, two-factor authentication (TOTP), a WebAuthn passkey, and server-side recovery.","Cet assistant sécurisé configure votre accès propriétaire en quelques étapes simples : mot de passe, double authentification (TOTP), passkey WebAuthn, puis la procédure de récupération sur le serveur.")}</p><p class="sm muted">${uiText("This setup link can only be used once. Your progress is saved on the server so you can resume later.","Ce lien d'amorçage est à usage unique. Vos progrès sont enregistrés sur le serveur : vous pouvez reprendre en cas d'interruption.")}</p>${nav(null,2,uiText("Get started →","Commencer →"))}</section>`;
  }else if(s===2){
   const badge=st.hasPassword?`<span class="step-ok">${uiText("Complete","Validé")}</span>`:`<span class="step-todo">${uiText("Required","Requis")}</span>`;
   body=`<section class="setup-step"><h3>2. ${uiText("Owner account","Compte propriétaire")} ${badge}</h3><p class="sm muted">${st.hasPassword?uiText("Your owner account is already set up. Continue or update your password below.","Votre compte propriétaire est déjà enregistré. Vous pouvez continuer ou mettre à jour votre mot de passe ci-dessous."):uiText("Choose a display name and set an owner password of at least 12 characters.","Choisissez votre nom d'affichage et définissez un mot de passe propriétaire d'au moins 12 caractères.")}</p><form method="post" action="/admin/setup/account"><input type="hidden" name="csrf" value="${tCsrf}"><label>${uiText("Display name","Nom d'affichage")}<input name="label" maxlength="64" value="${escHtml(st.ownerLabel||uiText("Owner","Propriétaire"))}" required></label><label>${uiText("Owner password (at least 12 characters)","Mot de passe propriétaire (12 caractères min.)")}<input name="password" type="password" minlength="12" maxlength="128" autocomplete="new-password" required></label><label>${uiText("Confirm password","Confirmer le mot de passe")}<input name="password_confirm" type="password" minlength="12" maxlength="128" autocomplete="new-password" required></label><button class="primary">${uiText("Save and continue →","Enregistrer et continuer →")}</button></form>${nav(1,st.hasPassword?3:null)}</section>`;
  }else if(s===3){
   const badge=st.totpVerified?`<span class="step-ok">${uiText("Verified","Vérifié")}</span>`:`<span class="step-todo">${uiText("Required","Requis")}</span>`;
   // The QR account name is bounded so any valid display name fits a supported QR version.
   const qrLabel=encodeURIComponent(st.ownerLabel||'owner').length<=48?(st.ownerLabel||'owner'):'owner';
   const totpInfo=ownerTotpKey?formatTotpUri(ownerTotpKey,qrLabel):null;
   const qrBlock=totpInfo?`<div class="qr-box">${qrSvg(totpInfo.uri,{sizePx:200})}</div><p class="xs muted">${uiText("Manual key (fallback):","Clé manuelle (secours) :")} <code>${escHtml(totpInfo.base32)}</code></p>`:`<p class="xs muted">${uiText("The TOTP key is configured on the server.","Clé TOTP configurée sur le serveur.")}</p>`;
   body=`<section class="setup-step"><h3>3. ${uiText("Two-factor authentication (TOTP)","Double authentification (TOTP)")} ${badge}</h3><p class="sm muted">${uiText("Scan this QR code with your authenticator app, then enter the first six-digit code.","Scannez ce QR code avec votre application d'authentification (Google Authenticator, Aegis, 1Password…) puis saisissez le premier code à 6 chiffres.")}</p>${qrBlock}<form method="post" action="/admin/setup/totp"><input type="hidden" name="csrf" value="${tCsrf}"><label>${uiText("First six-digit TOTP code","Premier code TOTP à 6 chiffres")}<input name="otp" inputmode="numeric" maxlength="6" autocomplete="one-time-code" required></label><button class="primary">${uiText("Verify and continue →","Vérifier et continuer →")}</button></form>${nav(2,st.totpVerified?4:null)}</section>`;
  }else if(s===4){
   const badge=passkeyCount>0?`<span class="step-ok">${passkeyCount} ${uiText("registered","enregistrée(s)")}</span>`:`<span class="step-todo">${uiText("Recommended","Recommandé")}</span>`;
   const pkCtrl=passkeys?`<label>${uiText("Device name","Nom de l'appareil")}<input id="pk-label" maxlength="64" value="${uiText("My device","Mon appareil")}"></label><button type="button" class="primary" data-passkey="/admin/passkeys" data-csrf="${tCsrf}" data-mode="register">${uiText("Register a passkey","Enregistrer une passkey")}</button><p id="pk-msg" role="status" class="sm muted"></p>`:`<p class="sm muted">${uiText("WebAuthn passkeys require HTTPS.","Les passkeys WebAuthn nécessitent HTTPS.")}</p>`;
   body=`<section class="setup-step"><h3>4. ${uiText("WebAuthn passkey","Passkey WebAuthn")} ${badge}</h3><p class="sm muted">${uiText("Register your device with Windows Hello, Touch ID or a FIDO2 key. Your passkey can also authorize assistants. The fallback asks for the owner secret from","Enregistrez votre appareil (Windows Hello, Touch ID ou clé FIDO2) pour vous connecter ensuite en un clic. La passkey sert aussi à autoriser vos assistants IA. Sans passkey, ces autorisations demandent le secret propriétaire de")} <code>owner-bootstrap.json</code> ${uiText("and a TOTP code.","et un code TOTP, pas le mot de passe de la console.")}</p>${pkCtrl}${nav(3,5,passkeyCount>0?uiText("Continue →","Continuer →"):uiText("Skip for now →","Ignorer pour le moment →"))}</section>`;
  }else if(s===5){
   body=`<section class="setup-step"><h3>5. ${uiText("Account recovery","Récupération du compte")} <span class="step-ok">Information</span></h3><p class="sm muted">${uiText("If you lose your password, TOTP device or passkey, a server administrator can recover owner access on the server:","NOMADE V1.0 ne délivre pas de codes de récupération. En cas de perte du mot de passe, du téléphone TOTP ou de la passkey, la récupération se fait uniquement sur le serveur, par une personne disposant des droits administrateur :")}</p><pre class="rec-codes">sudo node scripts/nomade-setup-link.mjs --recovery</pre><p class="sm muted">${uiText("This command issues a new one-time setup link. If you lost your TOTP device, also replace the TOTP key before scanning the QR code again. See Owner account recovery in the Security guide.","Cette commande émet un nouveau lien d'amorçage à usage unique. Si le téléphone TOTP est perdu, renouvelez aussi la clé TOTP avant de rescanner le QR code (voir le guide « Sécurité », section Récupération du compte propriétaire).")}</p>${nav(4,6,uiText("Continue →","Continuer →"))}</section>`;
  }else{
   const ready=st.hasPassword&&st.totpVerified;
   body=`<section class="setup-step"><h3>6. ${uiText("Confirm and lock setup","Confirmation et verrouillage")}</h3><ul class="wiz-sum"><li><span>${uiText("Owner account","Compte propriétaire")} (${escHtml(st.ownerLabel||uiText("Owner","Propriétaire"))})</span><span class="${st.hasPassword?'step-ok':'step-todo'}">${st.hasPassword?uiText("Complete","Validé"):uiText("Missing","Manquant")}</span></li><li><span>${uiText("Two-factor authentication (TOTP)","Double authentification (TOTP)")}</span><span class="${st.totpVerified?'step-ok':'step-todo'}">${st.totpVerified?uiText("Verified","Vérifié"):uiText("Missing","Manquant")}</span></li><li><span>${uiText("WebAuthn passkey","Passkey WebAuthn")}</span><span class="${passkeyCount>0?'step-ok':'step-todo'}">${passkeyCount>0?passkeyCount+` ${uiText("registered","enregistrée(s)")}`:uiText("Optional","Facultatif")}</span></li><li><span>${uiText("Recovery","Récupération")}</span><span class="step-ok">${uiText("On the server (--recovery)","Sur le serveur (--recovery)")}</span></li></ul><p class="sm muted">${ready?uiText("Everything is ready. Finish setup to lock this wizard and open your NOMADE desktop.","Tout est prêt. La validation verrouille définitivement cet assistant et ouvre votre dashboard NOMADE."):uiText("Complete steps 2 (Account) and 3 (TOTP) before finishing.","Complétez les étapes 2 (Compte) et 3 (TOTP) avant de finaliser.")}</p><form method="post" action="/admin/setup/complete"><input type="hidden" name="csrf" value="${tCsrf}"><button class="primary"${ready?'':' disabled'}>${uiText("Finish and open NOMADE","Terminer et ouvrir NOMADE")}</button></form>${nav(5,null)}</section>`;
  }
  return `${flash}<h2>${uiText("Initial setup — Step","Configuration initiale — Étape")} ${s}/6</h2>${bar}${body}`;
 }
 const statusOf={400:'invalid_request',403:'forbidden',404:'not_found',409:'conflict'};
 async function validSession(t,now){const rows=await pool.query('SELECT session_hash FROM aimh_admin_sessions WHERE session_hash=? AND expires_at>?',[hash(t),now]);return rows.length===1;}
 const day=s=>s?new Date(s*1000).toISOString().slice(0,10):null;
 async function apiRequest(req,res,now){
  const t=session(req,secure);
  if(!t||!await validSession(t,now))return json(res,401,{error:'session_required'});
  const name=req.url.slice('/admin/api/'.length);
  try{
   if(req.method==='GET'){
    if(name==='updates'&&secure&&ui.updates)return json(res,200,await ui.updates.status());
    if(name==='passkeys'){
     const list=passkeys?await passkeys.list():[];
     return json(res,200,{available:Boolean(passkeys),enroll_window_minutes:Math.round(enrollWindow/60),passkeys:list.map(k=>({id:String(k.id),label:String(k.label??'').slice(0,64),created_at:day(k.created_at),last_used_at:day(k.last_used_at)}))});
    }
    if(!['overview','projects','tree','agents','activity','system','proposals'].includes(name))return json(res,404,{error:'not_found'});
    return json(res,200,await ui.api[name]());
   }
   if(req.method==='POST'){
    if(req.headers.origin!==origin||!equal(req.headers['x-aimh-csrf'],csrf(t)))return json(res,403,{error:'forbidden'});
    if(!['note','propose','revoke-agent','check-updates','install-update','agent-memory'].includes(name))return json(res,404,{error:'not_found'});
    const body=await readJson(req);
    if(name==='install-update'||name==='check-updates'){
     if(!secure||!ui.updates)return json(res,404,{error:'not_found'});
     if(name==='check-updates')return json(res,200,await ui.updates.status(true));
     return json(res,202,await ui.updates.install(body));
    }
    if(name==='agent-memory'){
     if(!secure||typeof ui.api.updateAgentMemory!=='function')return json(res,404,{error:'not_found'});
     return json(res,200,await ui.api.updateAgentMemory(body));
    }
    if(name==='revoke-agent'){
     if(!secure||typeof ui.api.revokeAgent!=='function')return json(res,404,{error:'not_found'});
     return json(res,200,await ui.api.revokeAgent(body));
    }
    return json(res,200,await ui.api[name](body));
   }
   return json(res,405,{error:'method_not_allowed'});
  }catch(e){
   const code=statusOf[e?.status];
   if(e?.message==='Invalid body')return json(res,400,{error:'invalid_request'});
   return json(res,code?e.status:503,{error:code??'unavailable'});
  }
 }
 const loginPage=()=>uiOn?uiLogin():secure?login().replace('</label>','</label>').replace(`<button>${uiText("Sign in","Connexion")}</button>`,`<label>${uiText("Security code","Code de sécurité")}<input name="otp" inputmode="numeric" maxlength="6" autocomplete="one-time-code" required></label><button>${uiText("Sign in","Connexion")}</button>` ):login();
 const server=createServer((req,res)=>withUiLanguage(req,async()=>{
  try{
   const externalSetup=req.method==='GET'&&req.url?.split('?',1)[0]==='/admin/setup'&&
     ['cross-site','same-site'].includes(req.headers['sec-fetch-site']);
   const locale = uiOn&&uiLanguageRequest(req);
   const externalLanguage = locale&&['cross-site','same-site'].includes(req.headers['sec-fetch-site'])&&
     req.headers['sec-fetch-mode']==='navigate'&&req.headers['sec-fetch-dest']==='document'&&req.headers['sec-fetch-user']==='?1';
   if((secure?!acceptRequest(req):(req.socket.remoteAddress!=='127.0.0.1'||req.headers.host!==host))||req.headers.origin&&req.headers.origin!==origin||req.headers['sec-fetch-site']&& !['same-origin','none'].includes(req.headers['sec-fetch-site'])&&!externalLanguage)return out(res,403,externalSetup?
    `<h1>${uiText("Access denied","Accès refusé")}</h1><p class="muted sm">${uiText("Paste the setup link directly into the address bar of a browser that can reach the owner console. If the link has expired, generate a new one on the server.","Copiez le lien d’amorçage et collez-le directement dans la barre d’adresse d’un navigateur ayant accès à la console propriétaire. Si le lien a expiré, générez-en un nouveau sur le serveur.")}</p>`:
    `<h1>${uiText("Access denied","Accès refusé")}</h1>`);
   const path=req.url.split('?',1)[0];
   const allowedPaths=['/','/admin','/admin/login','/admin/logout',...setupPaths,...(passkeys?['/admin/passkeys/options','/admin/passkeys/verify','/admin/passkeys/revoke','/admin/login/passkey/options','/admin/login/passkey/verify']:[]),...(uiOn?[...UI_PATHS,...ADMIN_API_PATHS]:[])];
   if(!allowedPaths.includes(path))return out(res,404,`<h1>${uiText("Not found","Introuvable")}</h1>`);
   if(locale){
    const preference={'Set-Cookie':uiLanguageCookie(locale,secure)};
    // Cross-site redirect chains would hit the console guard again. Complete
    // the preference on a top-level document, with a same-origin next step.
    if(externalLanguage)return renderInUiLanguage(locale,()=>out(res,200,`<a class="btn primary" href="/admin">${uiText("Continue to NOMADE","Continuer vers NOMADE")}</a>`,preference));
    res.writeHead(303,{...headers,Location:'/admin',...preference});return res.end();
   }
   if(req.url.includes('?')&&!(req.method==='GET'&&path==='/admin/setup'))return out(res,404,`<h1>${uiText("Not found","Introuvable")}</h1>`);
   const now=Math.floor(clock()/1000);
   if(req.method==='GET'&&path==='/'){res.writeHead(303,{...headers,Location:'/admin'});return res.end();}
   if(uiOn&&(req.method==='GET'||req.method==='HEAD')&&ui.assets.has(path))return serveUiAsset(req,res,ui.assets.get(path),headers);
   if(uiOn&&path.startsWith('/admin/api/'))return await apiRequest(req,res,now);
   if(req.method==='GET'&&path==='/admin/setup'){
    const qs=req.url.includes('?')?new URLSearchParams(req.url.slice(req.url.indexOf('?')+1)):null;
    const rawToken=qs?.get('token');
    if(rawToken!==null&&rawToken!==undefined){
     const newTok=randomBytes(32).toString('base64url');
     const ok=await claimSetupToken(pool,{token:rawToken,sessionToken:newTok,sessionTtl:1800,clock});
     if(!ok)return out(res,403,`<h1>${uiText("Access denied","Accès refusé")}</h1><p class="muted sm">${uiText("This setup link is invalid, expired or already used. Generate a new link on the server with","Ce lien d'amorçage est invalide, expiré ou déjà utilisé. Générez un nouveau lien sur le serveur avec")} <code>sudo node scripts/nomade-setup-link.mjs</code>, ${uiText("then paste it directly into the address bar.","puis collez-le directement dans la barre d’adresse.")}</p>`);
     res.writeHead(303,{...headers,Location:'/admin/setup','Set-Cookie':cookie(newTok,1800,secure)});return res.end();
    }
    const t=session(req,secure);
    const st=await getSetupState(pool,{sessionToken:t});
    if(st.state==='completed'){res.writeHead(303,{...headers,Location:'/admin'});return res.end();}
    if(!t||!st.isSetupSession||!await validSession(t,now))return out(res,403,`<h1>${uiText("Access denied","Accès refusé")}</h1><p class="muted sm">${uiText("Open the setup link generated on the server with","Ouvrez le lien d'amorçage généré localement sur le serveur avec")} <code>sudo node scripts/nomade-setup-link.mjs</code>.</p>`);
    const reqStep=qs?.get('step')?Number(qs.get('step')):null;
    const pkCount=passkeys?(await passkeys.list().catch(()=>[])).length:0;
    const nonce=passkeys?randomBytes(16).toString('base64url'):null;
    return out(res,200,renderSetupWizard({st,token:t,step:reqStep,passkeyCount:pkCount}),{},nonce,nonce?passkeyClientScript:'');
   }
   if(req.method==='POST'){
    if(req.headers.origin!==origin)return out(res,403,`<h1>${uiText("Origin denied","Origine refusée")}</h1>`);
    if(passkeys&&(path==='/admin/login/passkey/options'||path==='/admin/login/passkey/verify')){
     const body=await readJson(req);
     if(path==='/admin/login/passkey/options'){
      if(Object.keys(body).length)return json(res,400,{error:'invalid_request'});
      const opts=await passkeys.authenticationOptions('admin-login');
      return opts?json(res,200,opts):json(res,404,{error:'no_passkey'});
     }
     const reservation=await reserveOwnerAttempt(pool,now,'passkey');
     if(!reservation)return json(res,429,{error:'rate_limited'});
     if(!await passkeys.authenticate('admin-login',body.response))return json(res,401,{error:'passkey_rejected'});
     await refundOwnerAttempt(pool,reservation);
     const old=session(req,secure);if(old)await pool.query('DELETE FROM aimh_admin_sessions WHERE session_hash=?',[hash(old)]);
     const token=randomBytes(32).toString('base64url');
     await pool.query('INSERT INTO aimh_admin_sessions(session_hash,expires_at) VALUES(?,?)',[hash(token),now+1800]);
     res.writeHead(200,{...headers,'Content-Type':'application/json','Set-Cookie':cookie(token,1800,secure)});
     return res.end(JSON.stringify({ok:true,redirect:'/admin'}));
    }
    if(path==='/admin/passkeys/options'||path==='/admin/passkeys/verify'){
     const t=session(req,secure);
     if(!t||!equal(req.headers['x-aimh-csrf'],csrf(t)))return json(res,403,{error:'forbidden'});
     const rows=await pool.query('SELECT expires_at FROM aimh_admin_sessions WHERE session_hash=? AND expires_at>?',[hash(t),now]);
     if(rows.length!==1)return json(res,401,{error:'session_required'});
     if(Number(rows[0].expires_at)-1800+enrollWindow<now)return json(res,401,{error:'recent_login_required'});
     const body=await readJson(req),binding='admin:'+hash(t);
     if(path==='/admin/passkeys/options'){if(Object.keys(body).length)return json(res,400,{error:'invalid_request'});return json(res,200,await passkeys.registrationOptions(binding));}
     if(Object.keys(body).some(k=>!['response','label'].includes(k)))return json(res,400,{error:'invalid_request'});
     return await passkeys.register(binding,body.response,body.label)?json(res,200,{ok:true}):json(res,400,{error:'passkey_rejected'});
    }
    const values=await form(req);
    if(path.startsWith('/admin/setup/')){
     const t=session(req,secure);
     if(!t||!equal(values.get('csrf'),csrf(t)))return out(res,403,`<h1>${uiText("Access denied","Accès refusé")}</h1>`);
     const st=await getSetupState(pool,{sessionToken:t});
     if(st.state==='completed'){res.writeHead(303,{...headers,Location:'/admin'});return res.end();}
     if(!st.isSetupSession||!await validSession(t,now))return out(res,403,`<h1>${uiText("Access denied","Accès refusé")}</h1>`);
     const pkCount=passkeys?(await passkeys.list().catch(()=>[])).length:0;
     const nonce=passkeys?randomBytes(16).toString('base64url'):null;
     if(path==='/admin/setup/account'){
      const pw=values.get('password')||'',pw2=values.get('password_confirm')||'',lbl=values.get('label')||'';
      if(pw!==pw2||pw.length<12||pw.length>128)return out(res,400,renderSetupWizard({st,token:t,step:2,passkeyCount:pkCount,flash:`<div class="banner bad" role="alert"><div>${uiText("Enter at least 12 characters and confirm the same password.","Le mot de passe doit contenir au moins 12 caractères et être confirmé à l'identique.")}</div></div>`}),{},nonce,nonce?passkeyClientScript:'');
      await saveOwnerAccount(pool,{sessionToken:t,label:lbl,password:pw});
      res.writeHead(303,{...headers,Location:'/admin/setup?step=3'});return res.end();
     }
     if(path==='/admin/setup/totp'){
      const otp=values.get('otp')||'';
      const ok=secure?await secondFactor(otp):/^[0-9]{6}$/.test(otp);
      if(!ok)return out(res,400,renderSetupWizard({st,token:t,step:3,passkeyCount:pkCount,flash:`<div class="banner bad" role="alert"><div>${uiText("The TOTP code is invalid or already used. Wait for the next six-digit code and try again.","Code TOTP invalide ou déjà utilisé. Attendez le prochain code à 6 chiffres et réessayez.")}</div></div>`}),{},nonce,nonce?passkeyClientScript:'');
      await markTotpVerified(pool,{sessionToken:t,clock});
      // A verified TOTP code is a fresh owner authentication: renew the setup session so the
      // passkey enrollment window (step 4) starts now rather than at link claim.
      await pool.query('UPDATE aimh_admin_sessions SET expires_at=? WHERE session_hash=?',[now+1800,hash(t)]);
      res.writeHead(303,{...headers,Location:'/admin/setup?step=4','Set-Cookie':cookie(t,1800,secure)});return res.end();
     }
     if(path==='/admin/setup/complete'){
      try{await completeSetup(pool,{sessionToken:t,clock});}
      catch{return out(res,400,renderSetupWizard({st,token:t,step:6,passkeyCount:pkCount,flash:`<div class="banner bad" role="alert"><div>${uiText("Set your password and verify the first TOTP code before continuing.","Veuillez d'abord définir votre mot de passe et vérifier le premier code TOTP.")}</div></div>`}),{},nonce,nonce?passkeyClientScript:'');}
      res.writeHead(303,{...headers,Location:'/admin'});return res.end();
     }
    }
    if(path==='/admin/login'){
     const reservation=await reserveOwnerAttempt(pool,now,'admin');
     if(!reservation)return out(res,429,`<h1>${uiText("Too many attempts","Trop de tentatives")}</h1>`);
     const credential=values.get('credential')||'';
     const validToken=tokenPattern.test(credential)&&equal(hash(credential),adminTokenHash);
     const validPw=!validToken&&(await verifyOwnerPassword(pool,credential));
     if(values.getAll('credential').length!==1||(!validToken&&!validPw))return await renderLogin(res,401,`<h1>${uiText("Access denied","Accès refusé")}</h1>`);
     if(secure&&(values.getAll('otp').length!==1||!await secondFactor(values.get('otp'))))return await renderLogin(res,401,`<h1>${uiText("Access denied","Accès refusé")}</h1>`);
     await refundOwnerAttempt(pool,reservation);
     const old=session(req,secure);if(old)await pool.query('DELETE FROM aimh_admin_sessions WHERE session_hash=?',[hash(old)]);
     const token=randomBytes(32).toString('base64url');
     await pool.query('INSERT INTO aimh_admin_sessions(session_hash,expires_at) VALUES(?,?)',[hash(token),now+1800]);
     return redirect(res,cookie(token,1800,secure));
    }
    if(path==='/admin/passkeys/revoke'){
     const t=session(req,secure);if(!t||!equal(values.get('csrf'),csrf(t)))return out(res,403,`<h1>${uiText("Access denied","Accès refusé")}</h1>`);
     const rows=await pool.query('SELECT session_hash FROM aimh_admin_sessions WHERE session_hash=? AND expires_at>?',[hash(t),now]);
     if(rows.length!==1)return out(res,401,`<h1>${uiText("Access denied","Accès refusé")}</h1>`);
     await passkeys.revoke(values.get('id')||'');
     res.writeHead(303,{...headers,Location:uiOn?'/admin#/security':'/admin'});return res.end();
    }
    if(path==='/admin/logout'){
     const t=session(req,secure);if(!t||!equal(values.get('csrf'),csrf(t)))return out(res,403,`<h1>${uiText("Access denied","Accès refusé")}</h1>`);
     await pool.query('DELETE FROM aimh_admin_sessions WHERE session_hash=?',[hash(t)]);
     return redirect(res,cookie('',0,secure));
    }
   }
   if(req.method!=='GET'||path!=='/admin')return out(res,405,`<h1>${uiText("Method not allowed","Méthode refusée")}</h1>`);
   const t=session(req,secure);
   if(!t)return await renderLogin(res,200);
   const rows=await pool.query('SELECT session_hash FROM aimh_admin_sessions WHERE session_hash=? AND expires_at>?',[hash(t),now]);
   if(rows.length!==1)return await renderLogin(res,200,'',{'Set-Cookie':cookie('',0,secure)});
   if(uiOn){const nonce=passkeys?randomBytes(16).toString('base64url'):null;res.writeHead(200,{...headers,'Content-Security-Policy':uiCsp(nonce),'Content-Type':'text/html; charset=utf-8'});return res.end(shellPage({csrf:csrf(t),nonce,envLabel:envLabel(),hasPasskeys:Boolean(passkeys)}));}
   const {counts}=await readAdminStatus(pool);
   const tiles=Object.entries(labels()).map(([key,label])=>'<article><small>'+label+'</small><strong>'+counts[key]+'</strong></article>').join('');
   let pk='',nonce=null;
   if(passkeys){
    nonce=randomBytes(16).toString('base64url');
    const esc=v=>String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    const list=(await passkeys.list()).map(k=>'<li>'+esc(k.label)+' · ajoutée '+new Date(k.created_at*1000).toISOString().slice(0,10)+(k.last_used_at?` · ${uiText("used","utilisée")} `+new Date(k.last_used_at*1000).toISOString().slice(0,10):'')+'<form method="post" action="/admin/passkeys/revoke"><input type="hidden" name="csrf" value="'+csrf(t)+'"><input type="hidden" name="id" value="'+k.id+`"><button>${uiText("Revoke","Révoquer")}</button></form></li>`).join('');
    pk=`<h2>${uiText("Owner passkeys","Passkeys propriétaire")}</h2><ul>`+(list||`<li>${uiText("No passkeys registered.","Aucune passkey enregistrée.")}</li>`)+`</ul><label for="pk-label">${uiText("Device name","Nom de l'appareil")}</label><input id="pk-label" maxlength="64" value="telephone"><button type="button" data-passkey="/admin/passkeys" data-csrf="`+csrf(t)+`" data-mode="register">${uiText("Add a passkey","Ajouter une passkey")}</button><p id="pk-msg" role="status"></p><p><small>${uiText("You can add one within","Ajout possible dans les")} `+Math.round(enrollWindow/60)+` ${uiText("minutes of signing in with the secret and code. These remain available as a fallback.","minutes qui suivent une connexion par secret et code. Le secret et le code restent valables en secours.")}</small></p>`;
   }
   return out(res,200,'<header><div><small>ENVIRONNEMENT LOCAL DE TEST</small><h1>NOMADE</h1></div><form method="post" action="/admin/logout"><input type="hidden" name="csrf" value="'+csrf(t)+`"><button>${uiText("Sign out","Déconnexion")}</button></form></header><p>${uiText("Memory and operations status · read only","État de la mémoire et des opérations · lecture seule")}</p><section>`+tiles+`</section><p>${uiText("Documents, secrets and identities are hidden.","Les documents, secrets et identités ne sont pas affichés.")}</p>`+pk,{},nonce);
  }catch{if(!res.headersSent&&!res.destroyed)out(res,503,`<h1>${uiText("Service unavailable","Service indisponible")}</h1>`);else res.destroy();}
 },uiOn?'en':'fr'));
 server.requestTimeout=10000;server.headersTimeout=5000;server.maxHeadersCount=30;
 return {server,listen:()=>{if(secure)throw Error('Use unified HTTPS server');return new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});}};
}
