#!/usr/bin/env node
// Generates a single-use, time-limited private setup link for first-run owner onboarding
// (or explicit owner-authorized --recovery on the server). Never weakens OAuth/TOTP/WebAuthn.
//   sudo node scripts/nomade-setup-link.mjs [--config /etc/nomade/config.json] [--ttl 1800] [--recovery] [--open]
import {spawn} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {networkInterfaces} from 'node:os';
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';
import mariadb from 'mariadb';
import {issueSetupToken} from '../src/owner-setup.mjs';

function lanIp() {
  for (const list of Object.values(networkInterfaces())) {
    for (const iface of list ?? []) {
      if (iface.family === 'IPv4' && !iface.internal && !iface.address.startsWith('100.')) return iface.address;
    }
  }
  return '<ip-lan-du-serveur>';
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
    open: {type: 'boolean', default: false}
  }});
  try {
    const res = await createSetupLink({configFile: v.config, ttlSeconds: Number(v.ttl), recovery: v.recovery === true});
    const mins = Math.round(Number(v.ttl) / 60);
    const ip = lanIp();
    console.log('\n=== NOMADE — Lien privé de première configuration (usage unique) ===');
    console.log(`Valide ${mins} minutes (jusqu'à ${new Date(res.expiresAt * 1000).toISOString()}) :\n`);
    console.log(`  ${res.url}\n`);
    console.log(`Accès direct habituel après configuration : ${res.directUrl}\n`);
    console.log('Si votre poste est connecté au tailnet Tailscale, ouvrez le lien directement.');
    console.log('Sinon, depuis votre poste client (Windows/macOS/Linux, sans installer Tailscale) :');
    console.log(`  node scripts/nomade-open.mjs --host ${res.host} --port ${res.adminPort} --ssh <utilisateur>@${ip} --url "${res.url}" --create-shortcut\n`);
    console.log('Pour vos accès quotidiens ensuite, double-cliquez simplement sur le raccourci NOMADE créé sur votre Bureau.');
    console.log('Ne partagez jamais ce lien. Il est invalidé automatiquement dès sa première ouverture.');
    if ((v.open || process.env.DISPLAY || process.env.WAYLAND_DISPLAY) && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) {
      spawn('xdg-open', [res.url], {detached: true, stdio: 'ignore'}).unref();
    }
  } catch (e) {
    console.error('Refusé :', String(e.message).slice(0, 200));
    process.exitCode = 1;
  }
}
