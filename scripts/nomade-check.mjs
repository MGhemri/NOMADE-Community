#!/usr/bin/env node
// NOMADE prerequisite & installation health checker.
// Verifies runtime prerequisites, prints clear progress, and outputs the direct console URL
// and ready-to-use access commands (Tailscale or LAN SSH tunnel). Never prints secrets.
import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {networkInterfaces} from 'node:os';
import {pathToFileURL} from 'node:url';

function hasCmd(cmd, args = ['--version']) {
  try {
    return execFileSync(cmd, args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim().split('\n')[0];
  } catch {
    return null;
  }
}

function lanIp() {
  for (const list of Object.values(networkInterfaces())) {
    for (const iface of list ?? []) {
      if (iface.family === 'IPv4' && !iface.internal && !iface.address.startsWith('100.')) return iface.address;
    }
  }
  return '<ip-lan>';
}

export function runChecks({configFile = '/etc/nomade/config.json'} = {}) {
  const major = Number(process.versions.node.split('.')[0]);
  const checks = [
    {name: 'Node.js (22 ou 24)', ok: major === 22 || major === 24, detail: `v${process.versions.node}`, fix: 'Installez Node.js 22 ou 24 (NodeSource ou nodejs.org).'},
    {name: 'Git', ok: Boolean(hasCmd('git')), detail: hasCmd('git') ?? 'absent', fix: 'sudo apt-get install -y git'},
    {name: 'tar', ok: Boolean(hasCmd('tar')), detail: hasCmd('tar') ?? 'absent', fix: 'sudo apt-get install -y tar'},
    {name: 'MariaDB client (mariadb)', ok: Boolean(hasCmd('mariadb')), detail: hasCmd('mariadb') ?? 'absent', fix: 'sudo apt-get install -y mariadb-server'},
    {name: 'MariaDB dump (mariadb-dump)', ok: Boolean(hasCmd('mariadb-dump')), detail: hasCmd('mariadb-dump') ?? 'absent', fix: 'sudo apt-get install -y mariadb-client'}
  ];
  let directUrl = null, host = null, adminPort = 8443;
  if (existsSync(configFile)) {
    try {
      const cfg = JSON.parse(readFileSync(configFile, 'utf8'));
      const u = new URL(cfg.origin);
      host = u.hostname;
      adminPort = cfg.adminUi?.privatePort ?? 8443;
      directUrl = `https://${host}:${adminPort}`;
      checks.push({name: 'Configuration NOMADE', ok: true, detail: configFile});
    } catch {
      checks.push({name: 'Configuration NOMADE', ok: false, detail: 'illisible (droits ou JSON)', fix: 'Vérifiez avec sudo.'});
    }
  } else {
    checks.push({name: 'Configuration NOMADE', ok: false, detail: 'non initialisée', fix: 'sudo node scripts/nomade-init.mjs --config-dir /etc/nomade --origin https://<votre-hôte>'});
  }
  return {checks, directUrl, host, adminPort, ok: checks.every(c => c.ok)};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {checks, directUrl, host, adminPort, ok} = runChecks();
  console.log('\n=== NOMADE — Vérification des prérequis et de l\'installation ===\n');
  for (const c of checks) {
    console.log(`  [${c.ok ? 'OK' : 'ACTION'}] ${c.name} : ${c.detail}`);
    if (!c.ok && c.fix) console.log(`           -> ${c.fix}`);
  }
  if (directUrl) {
    console.log(`\nAccès direct NOMADE : ${directUrl}`);
    console.log('Première configuration (lien privé à usage unique) :');
    console.log('  sudo node scripts/nomade-setup-link.mjs');
    console.log('\nAccès depuis un poste LAN sans Tailscale :');
    console.log(`  ssh -N -L ${adminPort}:127.0.0.1:${adminPort} <utilisateur>@${lanIp()}`);
    console.log(`  msedge --host-resolver-rules="MAP ${host} 127.0.0.1" ${directUrl}`);
  }
  console.log('\nNOMADE — Your memory. Your infrastructure. Any AI.\n');
  process.exitCode = ok ? 0 : 1;
}
