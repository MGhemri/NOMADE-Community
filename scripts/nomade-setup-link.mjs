#!/usr/bin/env node
// Generates a single-use, time-limited private setup link for first-run owner onboarding
// (or explicit owner-authorized --recovery on the server). Never weakens OAuth/TOTP/WebAuthn.
//   sudo node scripts/nomade-setup-link.mjs [--config /etc/nomade/config.json] [--ttl 1800] [--recovery] [--open]
import {spawn} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {networkInterfaces} from 'node:os';
import {isIPv4} from 'node:net';
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';
import mariadb from 'mariadb';
import {issueSetupToken} from '../src/owner-setup.mjs';

// Prefer the actual local address of the current SSH connection when sudo
// preserves SSH_CONNECTION. Otherwise use a non-Tailscale LAN interface.
export function clientSshTarget(env = process.env, interfaces = networkInterfaces()) {
  const candidates = Object.entries(interfaces).filter(([name]) => !/^(tailscale|docker|br-|veth|virbr|tun)/i.test(name))
    .flatMap(([, list]) => list ?? []).filter(i => i.family === 'IPv4' && !i.internal && isIPv4(i.address));
  const local = env.SSH_CONNECTION?.trim().split(/\s+/)[2];
  const ip = candidates.find(i => i.address === local)?.address ?? candidates[0]?.address;
  const user = env.SUDO_USER;
  return ip && typeof user === 'string' && /^[a-z_][a-z0-9_-]{0,31}$/.test(user) && user !== 'root' ? user + '@' + ip : null;
}

export async function createSetupLink({configFile = '/etc/nomade/config.json', ttlSeconds = 1800, recovery = false} = {}) {
  const config = JSON.parse(await readFile(configFile, 'utf8'));
  const origin = new URL(config.origin);
  const adminPort = config.adminUi?.privatePort ?? 8443;
  const host = origin.hostname;
  const pool = mariadb.createPool({
    host: '127.0.0.1', port: 3306, user: 'nomade_home_connector',
    password: config.dbPassword, database: 'nomade_home_connector',
    connectionLimit: 2, acquireTimeout: 5000
  });
  try {
    const {token, expiresAt} = await issueSetupToken(pool, {ttlSeconds, recovery});
    const url = `https://${host}:${adminPort}/admin/setup?token=${token}`;
    const directUrl = `https://${host}:${adminPort}`;
    return {url, directUrl, host, adminPort, expiresAt};
  } finally {
    await pool.end().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {values: v} = parseArgs({options: {
    config: {type: 'string', default: '/etc/nomade/config.json'},
    ttl: {type: 'string', default: '1800'},
    recovery: {type: 'boolean', default: false},
    open: {type: 'boolean', default: false},
    'client-handoff': {type: 'boolean', default: false},
    'rpi-connect': {type: 'boolean', default: false},
    funnel: {type: 'boolean', default: false}
  }});
  try {
    const res = await createSetupLink({configFile: v.config, ttlSeconds: Number(v.ttl), recovery: v.recovery === true});
    if (v['client-handoff']) {
      // Consumed by the local SSH client, never written to a file or application log.
      console.log('NOMADE_CLIENT_READY ' + res.url);
    } else {
    const mins = Math.round(Number(v.ttl) / 60);
    const ssh = clientSshTarget();
    console.log('\n=== NOMADE — Lien privé de première configuration (usage unique) ===');
    console.log(`Valide ${mins} minutes (jusqu'à ${new Date(res.expiresAt * 1000).toISOString()}) :\n`);
    // OSC 8 for compatible terminals; visible URL remains copyable everywhere.
    const clickable = u => !v['rpi-connect'] && process.stdout.isTTY && process.env.TERM !== 'dumb' ? `\x1b]8;;${u}\x1b\\${u}\x1b]8;;\x1b\\` : u;
    console.log(`  ${clickable(res.url)}\n`);
    console.log(`Accès direct habituel après configuration : ${clickable(res.directUrl)}\n`);
    if (v.funnel) {
      console.log('Si Funnel publie la console, ouvrez le lien sans VPN. Attendez la propagation DNS si le nom ne se résout pas.');
      console.log('If Funnel publishes the console, open the link without a VPN. Wait for DNS propagation if the name does not resolve.');
    } else {
      console.log('Sur votre ordinateur ou téléphone, connectez Tailscale au même réseau privé que ce serveur : https://tailscale.com/download');
    }
    console.log('Copiez le lien et collez-le directement dans la barre d’adresse du navigateur.');
    console.log('Copy the link and paste it directly into the browser address bar.');
    if (v['rpi-connect']) {
      console.log('Raspberry Pi Connect fournit uniquement le terminal. Utilisez un onglet séparé pour ouvrir NOMADE.');
      console.log('Raspberry Pi Connect provides the terminal only. Open NOMADE in a separate tab.');
    } else if (!v.funnel) {
    console.log('Alternative facultative sans Tailscale client : lanceur NOMADE sur votre ordinateur (Node.js et OpenSSH requis).');
    if (ssh) {
      console.log('Destination SSH détectée : ' + ssh + ' (à vérifier si plusieurs interfaces réseau).');
      console.log(`  node scripts/nomade-open.mjs --host ${res.host} --port ${res.adminPort} --ssh ${ssh} --create-shortcut`);
    } else {
      console.log('Utilisez votre propre destination SSH (utilisateur et adresse du serveur), selon le guide d’installation.');
    }
    console.log('Pour la première configuration par tunnel, ouvrez le lien privé dans le profil navigateur du lanceur, une fois le tunnel établi.');
    }
    console.log('Ne partagez jamais ce lien. Il est invalidé automatiquement dès sa première ouverture.');
    if (!v['rpi-connect'] && (v.open || process.env.DISPLAY || process.env.WAYLAND_DISPLAY) && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) {
      spawn('xdg-open', [res.url], {detached: true, stdio: 'ignore'}).unref();
    }
    }
  } catch (e) {
    console.error('Refusé :', String(e.message).slice(0, 200));
    process.exitCode = 1;
  }
}
