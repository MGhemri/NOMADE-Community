#!/usr/bin/env node
// Official cross-platform NOMADE private console launcher (Windows, macOS, Linux).
// Zero external dependencies, zero hardcoded host/IP/user. Preserves strict TLS
// verification, SSH server identity checks, WebAuthn RP ID and console isolation.
//
// Usage:
//   node nomade-open.mjs --host <your-nomade-host> [--port 8443] [--ssh <user@lan-ip>] [--url <setup-url>] [--create-shortcut]
//   node nomade-open.mjs   (reuses ~/.nomade/client.json saved on first run)
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {request as httpsRequest} from 'node:https';
import {createConnection} from 'node:net';
import {homedir, platform} from 'node:os';
import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';

const HOME_DIR = join(homedir(), '.nomade');
const CFG_PATH = join(HOME_DIR, 'client.json');
const INSTALLED_LAUNCHER = join(HOME_DIR, 'nomade-open.mjs');

// Strict argument validation: every value later reaches ssh, a browser command line or a
// desktop shortcut, so only plain DNS names, IPv4 addresses and POSIX user names are accepted.
const LABEL = '(?!-)[A-Za-z0-9-]{1,63}(?<!-)';
const DNS_RE = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})*$`);
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const SSH_USER_RE = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/;

export function validateHost(host) {
  if (typeof host !== 'string' || !DNS_RE.test(host) || IPV4_RE.test(host)) throw Error('Nom d\'hôte NOMADE invalide (nom DNS attendu, ex. nomade.exemple.ts.net)');
  return host.toLowerCase();
}

export function validateSsh(ssh) {
  if (ssh === null || ssh === undefined) return null;
  if (typeof ssh !== 'string') throw Error('Destination SSH invalide');
  const at = ssh.lastIndexOf('@');
  const user = at >= 0 ? ssh.slice(0, at) : null, target = at >= 0 ? ssh.slice(at + 1) : ssh;
  if ((user !== null && !SSH_USER_RE.test(user)) || !(DNS_RE.test(target) || IPV4_RE.test(target))) {
    throw Error('Destination SSH invalide (forme attendue : utilisateur@ip-ou-nom, sans option ni caractère spécial)');
  }
  return ssh;
}

export function validateTargetUrl(url, host, port) {
  const fallback = `https://${host}:${port}`;
  if (url === undefined || url === null) return fallback;
  let u;
  try { u = new URL(url); } catch { throw Error('Adresse --url invalide'); }
  if (u.protocol !== 'https:' || u.hostname !== host || u.port !== String(port) || u.username || u.password) {
    throw Error(`L'adresse --url doit commencer par ${fallback}/`);
  }
  return u.href;
}

// Quoting per target format. Values are already validated; the launcher path (user home) is
// the only free-form part, so it is escaped, or refused where no safe escaping exists.
const shQuote = v => `'${String(v).replace(/'/g, `'\\''`)}'`;
function cmdQuote(v) {
  if (/["%!^&|<>\r\n]/.test(v)) throw Error('Chemin du lanceur incompatible avec un raccourci Windows : ' + v);
  return `"${v}"`;
}
function desktopQuote(v) {
  if (/[\r\n\0]/.test(v)) throw Error('Chemin du lanceur incompatible avec un raccourci : ' + v);
  // Desktop Entry spec: escape " ` $ \ inside a quoted argument, then escape \ again for the string value, and double %.
  const inner = String(v).replace(/(["`$\\])/g, '\\$1').replace(/\\/g, '\\\\').replace(/%/g, '%%');
  return `"${inner}"`;
}

export function shortcutContent(os, {launcher, host, port, ssh}) {
  host = validateHost(host); ssh = validateSsh(ssh);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Port invalide');
  const args = ['--host', host, '--port', String(port), ...(ssh ? ['--ssh', ssh] : [])];
  if (os === 'win32') {
    return {name: 'NOMADE.cmd', mode: 0o644, text: `@echo off\r\ntitle NOMADE\r\nnode ${[launcher, ...args].map(cmdQuote).join(' ')}\r\nif errorlevel 1 pause\r\n`};
  }
  if (os === 'darwin') return {name: 'NOMADE.command', mode: 0o755, text: `#!/bin/sh\nexec node ${[launcher, ...args].map(shQuote).join(' ')}\n`};
  return {name: 'NOMADE.desktop', mode: 0o755, text: `[Desktop Entry]\nType=Application\nName=NOMADE\nComment=Your memory. Your infrastructure. Any AI.\nExec=node ${[launcher, ...args].map(desktopQuote).join(' ')}\nTerminal=true\n`};
}

export function probeTcp(host, port, timeoutMs = 1500) {
  return new Promise(resolve => {
    const sock = createConnection({host, port});
    const done = ok => { sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

// Strict HTTPS + TLS + hostname + NOMADE console probe.
// Refuses TCP-only false positives (e.g. Tailscale Funnel ingress closing TLS on port 8443).
export function probeHttpsConsole({host, connectHost = host, port, timeoutMs = 2500, ca = undefined}) {
  return new Promise(resolve => {
    const req = httpsRequest(
      {
        hostname: connectHost,
        port,
        path: '/admin',
        method: 'GET',
        servername: host,
        rejectUnauthorized: true,
        ...(ca ? {ca} : {}),
        headers: {Host: `${host}:${port}`, Connection: 'close'},
        timeout: timeoutMs
      },
      res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { if (body.length < 2048) body += chunk; });
        res.once('end', () => {
          const validStatus = res.statusCode === 200 || res.statusCode === 303;
          const isNomade = res.headers['x-frame-options'] === 'DENY' || /NOMADE/i.test(body);
          resolve(validStatus && isNomade);
        });
      }
    );
    req.once('timeout', () => { req.destroy(); resolve(false); });
    req.once('error', () => resolve(false));
    req.end();
  });
}

function hasSshClient() {
  const r = spawnSync('ssh', ['-V'], {stdio: 'ignore'});
  return !r.error;
}

function findBrowser() {
  const os = platform();
  if (os === 'win32') {
    for (const p of [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
    ]) if (existsSync(p)) return p;
  } else if (os === 'darwin') {
    for (const p of [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    ]) if (existsSync(p)) return p;
  } else {
    for (const p of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/microsoft-edge']) {
      if (existsSync(p)) return p;
    }
  }
  return null;
}

function installStandaloneLauncher(currentScript) {
  mkdirSync(HOME_DIR, {recursive: true, mode: 0o700});
  const src = resolve(currentScript);
  if (src !== INSTALLED_LAUNCHER) copyFileSync(src, INSTALLED_LAUNCHER);
  return INSTALLED_LAUNCHER;
}

function createDesktopShortcut({scriptPath, host, port, ssh}) {
  const launcher = installStandaloneLauncher(scriptPath);
  const desktop = join(homedir(), 'Desktop');
  if (!existsSync(desktop)) throw Error('Dossier Bureau introuvable : ' + desktop);
  const {name, mode, text} = shortcutContent(platform(), {launcher, host, port, ssh});
  const file = join(desktop, name);
  writeFileSync(file, text, {mode});
  return file;
}

function launchBrowser(browser, host, targetUrl, useLocalTunnel) {
  if (!browser) {
    if (useLocalTunnel) {
      // Through the SSH tunnel the hostname must resolve to 127.0.0.1 while TLS and WebAuthn keep
      // the real name: only the isolated Chromium profile can do that without system changes.
      console.log('\nAucun navigateur Chromium (Chrome, Edge, Brave, Chromium) détecté.');
      console.log(`Le tunnel local est actif, mais ${host} ne pointe pas vers 127.0.0.1 dans les autres navigateurs.`);
      console.log('Installez un navigateur Chromium puis relancez NOMADE, ou connectez cet appareil à Tailscale pour un accès direct.');
      return;
    }
    console.log('\nAucun navigateur Chromium détecté. Ouvrez cette adresse manuellement :', targetUrl);
    return;
  }
  // Isolated profile per NOMADE host so an already-open Chrome instance never overrides --host-resolver-rules.
  const hostTag = createHash('sha256').update(host).digest('hex').slice(0, 12);
  // Private per-user location (never a shared temporary directory): ~/.nomade/browser-<hash>, mode 0700.
  mkdirSync(HOME_DIR, {recursive: true, mode: 0o700});
  const profileDir = join(HOME_DIR, `browser-${hostTag}`);
  mkdirSync(profileDir, {recursive: true, mode: 0o700});
  if (platform() !== 'win32') { chmodSync(HOME_DIR, 0o700); chmodSync(profileDir, 0o700); }
  const args = [`--user-data-dir=${profileDir}`, '--no-first-run', '--new-window'];
  if (useLocalTunnel) args.push(`--host-resolver-rules=MAP ${host} 127.0.0.1`);
  args.push(targetUrl);
  spawn(browser, args, {detached: true, stdio: 'ignore'}).unref();
}

async function startManagedTunnel(host, port, ssh) {
  let stopping = false;
  let child = null;
  process.on('SIGINT', () => { stopping = true; try { child?.kill(); } catch {} process.exit(0); });
  process.on('SIGTERM', () => { stopping = true; try { child?.kill(); } catch {} process.exit(0); });

  const openOnce = async () => {
    // Preserves SSH server host key verification (never disables StrictHostKeyChecking).
    child = spawn('ssh', [
      '-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
      '-L', `127.0.0.1:${port}:127.0.0.1:${port}`, '--', validateSsh(ssh)
    ], {stdio: 'inherit'});
    for (let i = 0; i < 45; i++) {
      if (child.exitCode !== null) return false;
      if (await probeHttpsConsole({host, connectHost: '127.0.0.1', port, timeoutMs: 1500})) return true;
      await new Promise(r => setTimeout(r, 400));
    }
    try { child.kill(); } catch {}
    return false;
  };

  if (!(await openOnce())) return null;

  const watch = () => {
    child.once('exit', async () => {
      if (stopping) return;
      console.log('\nConnexion interrompue (redémarrage serveur ou coupure réseau). Reconnexion automatique…');
      while (!stopping) {
        await new Promise(r => setTimeout(r, 3000));
        if (await openOnce()) {
          console.log(`Console NOMADE rétablie et vérifiée en HTTPS sur 127.0.0.1:${port}.`);
          watch();
          return;
        }
      }
    });
  };
  watch();
  return () => { stopping = true; try { child?.kill(); } catch {} };
}

async function main() {
  const {values: v} = parseArgs({options: {
    host: {type: 'string'}, port: {type: 'string'}, ssh: {type: 'string'},
    url: {type: 'string'}, 'create-shortcut': {type: 'boolean', default: false},
    'shortcut-only': {type: 'boolean', default: false}, 'no-open': {type: 'boolean', default: false}
  }});
  let saved = {};
  if (existsSync(CFG_PATH)) { try { saved = JSON.parse(readFileSync(CFG_PATH, 'utf8')); } catch {} }
  const port = Number(v.port || saved.port || 8443);
  if (!(v.host || saved.host) || !Number.isInteger(port) || port < 1024 || port > 65535) {
    console.error('Usage : node nomade-open.mjs --host <votre-hôte> [--port 8443] [--ssh <utilisateur@ip-lan>] [--create-shortcut]');
    process.exit(1);
  }
  let host, ssh, targetUrl;
  try {
    host = validateHost(v.host || saved.host);
    ssh = validateSsh(v.ssh ?? saved.ssh ?? null);
    targetUrl = validateTargetUrl(v.url, host, port);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  mkdirSync(HOME_DIR, {recursive: true, mode: 0o700});
  writeFileSync(CFG_PATH, JSON.stringify({host, port, ...(ssh ? {ssh} : {})}, null, 2) + '\n', {mode: 0o600});

  if (v['create-shortcut'] || v['shortcut-only']) {
    const shortcut = createDesktopShortcut({scriptPath: process.argv[1], host, port, ssh});
    console.log('Lanceur autonome installé dans :', INSTALLED_LAUNCHER);
    console.log('Raccourci permanent NOMADE créé sur le Bureau :', shortcut);
    if (v['shortcut-only']) return;
  }

  console.log(`Vérification HTTPS directe de NOMADE (${host}:${port})…`);

  let useLocalTunnel = false;
  if (await probeHttpsConsole({host, connectHost: host, port, timeoutMs: 2500})) {
    console.log('Accès HTTPS direct validé (réseau privé / Tailscale).');
  } else {
    useLocalTunnel = true;
    if (await probeTcp('127.0.0.1', port, 500)) {
      if (await probeHttpsConsole({host, connectHost: '127.0.0.1', port, timeoutMs: 2000})) {
        console.log(`Tunnel HTTPS NOMADE déjà actif et vérifié sur 127.0.0.1:${port}.`);
      } else {
        console.error(`\nConflit de port local : le port 127.0.0.1:${port} est déjà utilisé par un autre programme.`);
        console.error('Fermez le programme qui occupe ce port ou configurez un autre --admin-port sur le serveur NOMADE.');
        process.exit(1);
      }
    } else {
      if (!ssh) {
        console.error('\nLe serveur NOMADE est inaccessible directement en HTTPS depuis ce poste.');
        console.error('Option 1 (recommandée) : installez et connectez Tailscale sur cet appareil.');
        console.error('Option 2 (LAN sans Tailscale) : relancez avec --ssh <utilisateur@ip-lan>');
        process.exit(1);
      }
      if (!hasSshClient()) {
        console.error('\nClient SSH introuvable sur ce poste.');
        console.error('Activez OpenSSH Client (Windows/macOS/Linux) ou installez Tailscale pour un accès direct sans tunnel.');
        process.exit(1);
      }
      console.log(`Ouverture du tunnel sécurisé local 127.0.0.1:${port} vers ${ssh}…`);
      const stop = await startManagedTunnel(host, port, ssh);
      if (!stop) {
        console.error('\nImpossible d\'établir une connexion HTTPS vérifiée avec la console NOMADE.');
        console.error('Vérifiez que le serveur est allumé, que nomade-home.service est actif et que SSH répond.');
        process.exit(1);
      }
      console.log(`Console NOMADE vérifiée en HTTPS via 127.0.0.1:${port} (reconnexion automatique active).`);
    }
  }

  if (!v['no-open']) {
    console.log('Ouverture de NOMADE dans un profil navigateur isolé…');
    launchBrowser(findBrowser(), host, targetUrl, useLocalTunnel);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error('Erreur NOMADE :', e.message); process.exit(1); });
}
