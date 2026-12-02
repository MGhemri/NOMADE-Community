#!/usr/bin/env node
// Open or close NOMADE to the Internet through Tailscale Funnel, so that:
//   https://<host>         redirects to the owner console and serves the MCP/OAuth endpoints
//   https://<host>:8443    serves the owner console (passkey + TOTP)
// and nothing needs to be installed on the device that opens NOMADE.
//   nomade-public.mjs on|off|status [--config /etc/nomade/config.json] [--yes] [--no-verify]
// Exit codes: 0 done, 1 failed, 2 declined. Reads only the host name and console port from the
// configuration; never prints or stores a secret. Reversible with `off`.
import {execFile} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {request} from 'node:https';
import {createInterface} from 'node:readline/promises';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';

export const FUNNEL_PORTS = [443, 8443, 10000];
const MCP_PORT = 18445;
const FUNNEL_LINK = /https:\/\/login\.tailscale\.com\/f\/funnel[^\s'"]*/;
const french = /^fr/i.test(process.env.LANG ?? '');
const t = (fr, en) => (french ? fr : en);

export async function readTarget(configPath) {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const host = new URL(config.origin).hostname;
  const adminPort = config.adminUi?.privatePort;
  if (!FUNNEL_PORTS.includes(adminPort)) throw Error(`Tailscale Funnel can only publish ports 443, 8443 or 10000; the console port is ${adminPort}.`);
  return {host, adminPort};
}

export const run = (command, args, timeoutMs = 60000) => new Promise(resolve => {
  execFile(command, args, {timeout: timeoutMs, encoding: 'utf8'}, (error, stdout, stderr) => {
    resolve({code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: `${stdout}${stderr}`});
  });
});

const forward = (port, backend) => ['funnel', '--bg', '--tcp', String(port), `tcp://127.0.0.1:${backend}`];

async function funnelOn(port, backend, {run: exec, log, sleep, funnelWaitMs}) {
  const deadline = Date.now() + funnelWaitMs;
  let shown = false;
  for (;;) {
    const result = await exec('tailscale', forward(port, backend));
    if (result.code === 0) return {ok: true};
    const link = result.out.match(FUNNEL_LINK)?.[0];
    if (!link) return {ok: false, code: 'TAILSCALE_FAILED', message: `tailscale funnel failed: ${result.out.trim().slice(0, 200)}`};
    if (!shown) {
      shown = true;
      log(t('\nFunnel (accès public) n\'est pas encore autorisé sur votre compte Tailscale.\nOuvrez ce lien, connectez-vous et cliquez sur "Enable" (une seule fois) :\n', '\nFunnel (public access) is not yet allowed on your Tailscale account.\nOpen this link, sign in and click "Enable" (once):\n') + `\n  ${link}\n`);
      log(t('Je continue automatiquement dès que c\'est fait...', 'I will continue automatically as soon as it is done...'));
    }
    if (Date.now() >= deadline) return {ok: false, code: 'FUNNEL_NOT_ENABLED', message: `Funnel is not enabled on the tailnet: ${link}`};
    await sleep(5000);
  }
}

export async function probeHttps({host, port, path}) {
  return new Promise(resolve => {
    const req = request({hostname: host, port, path, method: 'GET', rejectUnauthorized: true, servername: host, timeout: 8000, headers: {Connection: 'close'}},
      res => { res.resume(); resolve({ok: res.statusCode < 500, status: res.statusCode}); });
    req.once('timeout', () => { req.destroy(); resolve({ok: false}); });
    req.once('error', () => resolve({ok: false}));
    req.end();
  });
}

export async function enablePublic({host, adminPort}, {run: exec = run, confirm, probe = probeHttps, log = console.log, sleep = ms => new Promise(r => setTimeout(r, ms)), funnelWaitMs = 300000, verifyMs = 180000} = {}) {
  log(t(`\nRendre NOMADE accessible depuis Internet ?\n  https://${host}          connexion de Claude, ChatGPT, Antigravity (MCP) ; ouvre le tableau de bord\n  https://${host}:${adminPort}/admin   tableau de bord, protégé par votre passkey et votre code TOTP\n  Aucune application Tailscale n'est nécessaire pour l'ouvrir. Le nom HTTPS devient public (journaux de transparence des certificats).\n  Réversible à tout moment : node scripts/nomade-public.mjs off\n`,
    `\nMake NOMADE reachable from the Internet?\n  https://${host}          Claude, ChatGPT and Antigravity connections (MCP); opens the dashboard\n  https://${host}:${adminPort}/admin   dashboard, protected by your passkey and your TOTP code\n  No Tailscale app is needed to open it. The HTTPS name becomes public (certificate transparency logs).\n  Reversible at any time: node scripts/nomade-public.mjs off\n`));
  if (!await confirm()) return {ok: false, code: 'DECLINED', message: 'Not enabled.'};
  const options = {run: exec, log, sleep, funnelWaitMs};
  for (const [port, backend] of [[443, MCP_PORT], [adminPort, adminPort]]) {
    const result = await funnelOn(port, backend, options);
    if (!result.ok) return result;
  }
  log(t('Publication demandée. Vérification depuis Internet...', 'Publication requested. Checking from the Internet...'));
  const deadline = Date.now() + verifyMs;
  let verified = false;
  for (;;) {
    const [mcp, consoleCheck] = await Promise.all([probe({host, port: 443, path: '/'}), probe({host, port: adminPort, path: '/admin'})]);
    if (mcp.ok && consoleCheck.ok) { verified = true; break; }
    if (Date.now() >= deadline) break;
    await sleep(5000);
  }
  if (verified) log(t(`\n[OK] NOMADE est public : ouvrez https://${host}\n`, `\n[OK] NOMADE is public: open https://${host}\n`));
  else log(t(`\nLa publication est faite mais l'adresse ne répond pas encore. Le DNS public de Tailscale peut mettre jusqu'à 10 minutes après la première activation : réessayez https://${host} dans un moment.\n`, `\nPublication is done but the address does not answer yet. Tailscale's public DNS can take up to 10 minutes after the first activation: try https://${host} again shortly.\n`));
  return {ok: true, verified};
}

export async function disablePublic({host, adminPort}, {run: exec = run, log = console.log} = {}) {
  let failed = false;
  for (const [port, backend] of [[443, MCP_PORT], [adminPort, adminPort]]) {
    const result = await exec('tailscale', ['funnel', `--tcp=${port}`, `tcp://127.0.0.1:${backend}`, 'off']);
    if (result.code !== 0) failed = true;
  }
  const restore = await exec('tailscale', ['serve', '--bg', `--tcp=${adminPort}`, `tcp://127.0.0.1:${adminPort}`]);
  if (restore.code !== 0) failed = true;
  log(failed ? t('Fermeture incomplète : vérifiez "tailscale funnel status".', 'Closing incomplete: check "tailscale funnel status".')
    : t(`NOMADE n'est plus public. La console reste disponible sur votre réseau Tailscale : https://${host}:${adminPort}/admin`, `NOMADE is no longer public. The console stays available on your Tailscale network: https://${host}:${adminPort}/admin`));
  return {ok: !failed};
}

export async function publicStatus({host, adminPort}, {run: exec = run} = {}) {
  const result = await exec('tailscale', ['funnel', 'status', '--json']);
  let status = {};
  try { status = JSON.parse(result.out); } catch { /* not configured */ }
  const open = port => Boolean(status.TCP?.[port]) && status.AllowFunnel?.[`${host}:${port}`] === true;
  return {mcp: open(443), console: open(adminPort)};
}

async function askConsent() {
  const rl = createInterface({input: process.stdin, output: process.stdout});
  try {
    const answer = (await rl.question(t('Activer ? [O/n] ', 'Enable? [Y/n] '))).trim().toLowerCase();
    return answer === '' || ['y', 'yes', 'o', 'oui'].includes(answer);
  } finally { rl.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const {values, positionals} = parseArgs({allowPositionals: true, options: {config: {type: 'string', default: '/etc/nomade/config.json'}, yes: {type: 'boolean'}, 'no-verify': {type: 'boolean'}}});
    const action = positionals[0];
    if (!['on', 'off', 'status'].includes(action)) throw Error('Usage: nomade-public.mjs on|off|status [--config /etc/nomade/config.json] [--yes] [--no-verify]');
    const target = await readTarget(values.config);
    let result;
    if (action === 'on') {
      result = await enablePublic(target, {confirm: values.yes ? async () => true : askConsent, verifyMs: values['no-verify'] ? 0 : 180000});
      if (!result.ok) console.error(result.message);
      process.exitCode = result.ok ? 0 : result.code === 'DECLINED' ? 2 : 1;
    } else if (action === 'off') {
      result = await disablePublic(target);
      process.exitCode = result.ok ? 0 : 1;
    } else {
      const status = await publicStatus(target);
      console.log(`https://${target.host}  : ${status.mcp ? 'public' : 'private'}\nhttps://${target.host}:${target.adminPort}/admin : ${status.console ? 'public' : 'private'}`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
