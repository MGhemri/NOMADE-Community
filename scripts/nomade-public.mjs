#!/usr/bin/env node
// Open or close NOMADE to the Internet through Tailscale Funnel, so that:
//   https://<host>         redirects to the owner console and serves the MCP/OAuth endpoints
//   https://<host>:8443    serves the owner console (passkey + TOTP)
// and nothing needs to be installed on the device that opens NOMADE.
//   nomade-public.mjs on|off|status [--config /etc/nomade/config.json] [--yes] [--no-verify]
//
// Opening is a TRANSACTION: the previous Tailscale serve/funnel state is recorded first; if any
// step fails (or the public address answers wrongly), the previous state is restored and the
// restoration is verified. NOMADE never says "stays private" unless that was verified.
// Exit codes: 0 public and verified from the Internet; 4 published, verification pending
// (DNS propagation); 2 declined; 1 failed, no new exposure verified; 3 failed and a public
// exposure may remain: run `off` and check `tailscale funnel status`.
// Reads only the host name and the console port from the configuration; never prints a secret.
import {execFile} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline/promises';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {probeHttpsConsole} from './nomade-open.mjs';
import {checkPublicAccess, describe} from './nomade-public-check.mjs';

export const FUNNEL_PORTS = [443, 8443, 10000];
const MCP_PORT = 18445;
const FUNNEL_LINK = /https:\/\/login\.tailscale\.com\/f\/funnel[^\s'"]*/;
const french = /^fr/i.test(process.env.LANG ?? '');
const t = (fr, en) => (french ? fr : en);

export async function readTarget(configPath) {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const host = new URL(config.origin).hostname;
  const adminPort = config.adminUi?.privatePort;
  if (adminPort === 443 || !FUNNEL_PORTS.includes(adminPort)) throw Error(`Tailscale Funnel can only publish ports 443, 8443 or 10000; the console must use 8443 or 10000, not ${adminPort}.`);
  return {host, adminPort};
}

export const run = (command, args, timeoutMs = 60000) => new Promise(resolve => {
  execFile(command, args, {timeout: timeoutMs, encoding: 'utf8'}, (error, stdout, stderr) => {
    resolve({code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: `${stdout}${stderr}`});
  });
});

const mappings = ({adminPort}) => [[443, MCP_PORT], [adminPort, adminPort]];
const funnelArgs = (port, backend) => ['funnel', '--bg', '--tcp', String(port), `tcp://127.0.0.1:${backend}`];
const funnelOffArgs = (port, backend) => ['funnel', `--tcp=${port}`, `tcp://127.0.0.1:${backend}`, 'off'];
const serveArgs = (port, forwardTo) => ['serve', '--bg', `--tcp=${port}`, `tcp://${forwardTo}`];

// Current serve/funnel state, or null when it cannot be read (then nothing may be assumed).
export async function readNetwork(exec, host) {
  const result = await exec('tailscale', ['serve', 'status', '--json']);
  if (result.code !== 0) return null;
  try {
    const raw = JSON.parse(result.out.trim() || '{}');
    return {raw, forward: port => raw.TCP?.[port]?.TCPForward ?? null, funnel: port => raw.AllowFunnel?.[`${host}:${port}`] === true, anyFunnel: Object.values(raw.AllowFunnel ?? {}).some(Boolean)};
  } catch { return null; }
}

async function funnelOn(port, backend, {run: exec, log, sleep, funnelWaitMs}) {
  const deadline = Date.now() + funnelWaitMs;
  let shown = false;
  for (;;) {
    const result = await exec('tailscale', funnelArgs(port, backend));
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

// Restore the recorded state for the ports this run touched, then VERIFY it.
// Result: restored (state equals the record), exposed (a public mapping exists that did not before;
// null when the state cannot be read), privateOk (the private console still answers).
export async function rollback(target, before, touched, {run: exec, probeLocal, log}) {
  const {host, adminPort} = target;
  const backends = new Map(mappings(target));
  const apply = async () => {
    for (const port of [...touched].reverse()) {
      if (!before.funnel(port)) await exec('tailscale', funnelOffArgs(port, backends.get(port)));
      const previous = before.forward(port);
      if (previous) await exec('tailscale', before.funnel(port) ? funnelArgs(port, Number(previous.split(':').pop())) : serveArgs(port, previous));
    }
  };
  await apply();
  let now = await readNetwork(exec, host);
  // Some Tailscale builds leave only the AllowFunnel flag behind. If nothing public existed before,
  // only reset when both snapshots contain no unrelated configuration.
  if (now && touched.some(port => now.funnel(port) && !before.funnel(port)) && !before.anyFunnel && before.raw && Object.keys(before.raw.TCP ?? {}).every(p => touched.includes(Number(p))) && Object.keys(now.raw.TCP ?? {}).every(p => touched.includes(Number(p))) && [before.raw, now.raw].every(raw => Object.keys(raw).every(k => ['TCP','AllowFunnel'].includes(k) || (raw[k] && typeof raw[k] === 'object' && !Object.keys(raw[k]).length)))) {
    await exec('tailscale', ['funnel', 'reset']);
    await apply();
    now = await readNetwork(exec, host);
  }
  const exposed = now === null ? null : touched.some(port => now.funnel(port) && !before.funnel(port));
  const restored = now !== null && touched.every(port => (now.forward(port) ?? null) === (before.forward(port) ?? null) && now.funnel(port) === before.funnel(port));
  const privateOk = before.forward(adminPort) ? Boolean(restored && await probeLocal()) : exposed === false;
  const result = {restored, exposed, privateOk};
  if (exposed === false && restored && privateOk) log(t('Retour arrière vérifié : état précédent restauré, aucune nouvelle exposition publique.', 'Rollback verified: previous state restored, no new public exposure.'));
  else log(t('ATTENTION : le retour arrière n\'a pas pu être vérifié. NOMADE peut rester exposé publiquement. Vérifiez "tailscale funnel status" puis lancez : node scripts/nomade-public.mjs off', 'WARNING: the rollback could not be verified. NOMADE may remain publicly exposed. Check "tailscale funnel status", then run: node scripts/nomade-public.mjs off'));
  return result;
}

const failure = (code, message, rolled = null) => ({ok: false, code, message, rollback: rolled,
  exposure: rolled === null ? 'none' : (rolled.exposed === false && rolled.restored && rolled.privateOk) ? 'none' : 'possible'});

export async function enablePublic(target, {run: exec = run, confirm, check, probeLocal, log = console.log, sleep = ms => new Promise(r => setTimeout(r, ms)), funnelWaitMs = 300000, verifyMs = 180000} = {}) {
  const {host, adminPort} = target;
  check ??= () => checkPublicAccess({host, adminPort});
  probeLocal ??= () => probeHttpsConsole({host, connectHost: '127.0.0.1', port: adminPort});
  log(t(`\nRendre NOMADE accessible depuis Internet ?\n  https://${host}          connexion de Claude, ChatGPT, Antigravity (MCP) ; ouvre le tableau de bord\n  https://${host}:${adminPort}/admin   tableau de bord, protégé par votre passkey et votre code TOTP\n  Aucune application Tailscale n'est nécessaire pour l'ouvrir. Le nom HTTPS devient public (journaux de transparence des certificats).\n  Réversible à tout moment : node scripts/nomade-public.mjs off\n`,
    `\nMake NOMADE reachable from the Internet?\n  https://${host}          Claude, ChatGPT and Antigravity connections (MCP); opens the dashboard\n  https://${host}:${adminPort}/admin   dashboard, protected by your passkey and your TOTP code\n  No Tailscale app is needed to open it. The HTTPS name becomes public (certificate transparency logs).\n  Reversible at any time: node scripts/nomade-public.mjs off\n`));
  if (!await confirm()) return {ok: false, code: 'DECLINED', message: 'Not enabled.', exposure: 'none'};

  // 1. Record the current state. Without it, nothing is changed.
  const before = await readNetwork(exec, host);
  if (before === null) return {...failure('SNAPSHOT_FAILED', 'Cannot read the current Tailscale state; nothing was changed.'), exposure: 'possible'};
  for (const [port, backend] of mappings(target)) {
    const existing = before.forward(port);
    if (existing && existing !== `127.0.0.1:${backend}`) return failure('EXISTING_CONFIG', `Port ${port} already forwards to ${existing}; nothing was changed. Use the manual guide.`);
  }

  // 2. Apply, port by port. A port counts as touched before its command runs: a failing command may still have changed it.
  const touched = [];
  const options = {run: exec, log, sleep, funnelWaitMs};
  for (const [port, backend] of mappings(target)) {
    touched.push(port);
    const result = await funnelOn(port, backend, options);
    if (!result.ok) {
      log(t('Échec de la publication : retour à l\'état précédent...', 'Publication failed: returning to the previous state...'));
      return {...failure(result.code, result.message, await rollback(target, before, touched, {run: exec, probeLocal, log}))};
    }
  }

  // 3. Verify from outside the tailnet. Wrong answers undo everything; "not reachable yet" does not.
  if (verifyMs <= 0) {
    log(t(`\nPublication demandée, non vérifiée (--no-verify). Vérifiez : node scripts/nomade-public-check.mjs ${host}\n`, `\nPublication requested, not verified (--no-verify). Check: node scripts/nomade-public-check.mjs ${host}\n`));
    return {ok: true, state: 'requested', verified: false};
  }
  log(t('Publication demandée. Vérification depuis Internet (DNS public, sans Tailscale)...', 'Publication requested. Checking from the Internet (public DNS, no Tailscale)...'));
  const deadline = Date.now() + verifyMs;
  let last;
  for (;;) {
    last = await check();
    if (last.state === 'public' || Date.now() >= deadline) break;
    await sleep(5000);
  }
  if (last.state === 'public') {
    log(t(`\n[OK] Accès public vérifié depuis Internet : tous les points répondent comme attendu.\n     Certains réseaux ou services peuvent encore attendre la propagation DNS. Réessayez après quelques minutes si l’adresse ne se résout pas.\n     Ouvrez https://${host}\n`, `\n[OK] Public access verified from the Internet: every endpoint answers as expected.\n     Some networks or services may still be waiting for DNS propagation. Retry in a few minutes if the address does not resolve.\n     Open https://${host}\n`));
    return {ok: true, state: 'public', verified: true, checks: last.checks};
  }
  if (last.state === 'propagating') {
    log(t(`\nPublication faite, mais l'adresse ne répond pas encore depuis Internet (propagation DNS en cours, jusqu'à 10 minutes après la première activation).\nNOMADE est exposé publiquement dès qu'elle répond. Vérifiez plus tard : node scripts/nomade-public-check.mjs ${host}\n`, `\nPublication done, but the address does not answer from the Internet yet (DNS propagation in progress, up to 10 minutes after the first activation).\nNOMADE is publicly exposed as soon as it answers. Check later: node scripts/nomade-public-check.mjs ${host}\n`));
    return {ok: true, state: 'propagating', verified: false, checks: last.checks};
  }
  log(describe(last));
  log(t('L\'adresse publique répond mais pas comme NOMADE : retour à l\'état précédent...', 'The public address answers, but not as NOMADE: returning to the previous state...'));
  return {...failure('VERIFY_FAILED', 'The public address answers, but not as NOMADE.', await rollback(target, before, touched, {run: exec, probeLocal, log})), checks: last.checks};
}

export async function disablePublic(target, {run: exec = run, probeLocal, log = console.log} = {}) {
  const {host, adminPort} = target;
  probeLocal ??= () => probeHttpsConsole({host, connectHost: '127.0.0.1', port: adminPort});
  const before = await readNetwork(exec, host);
  const ports = mappings(target).map(([port]) => port);
  const touchedBefore = {funnel: () => false, forward: port => (port === adminPort ? `127.0.0.1:${adminPort}` : null), anyFunnel: before?.anyFunnel ?? true, raw: before?.raw};
  const result = await rollback(target, touchedBefore, ports, {run: exec, probeLocal, log: () => {}});
  const closed = result.exposed === false && result.restored && result.privateOk;
  log(closed ? t(`NOMADE n'est plus public (vérifié). La console reste disponible sur votre réseau Tailscale : https://${host}:${adminPort}/admin`, `NOMADE is no longer public (verified). The console stays available on your Tailscale network: https://${host}:${adminPort}/admin`)
    : t('ATTENTION : la fermeture n\'a pas pu être vérifiée. Vérifiez "tailscale funnel status".', 'WARNING: closing could not be verified. Check "tailscale funnel status".'));
  return {ok: closed, ...result};
}

export async function publicStatus({host, adminPort}, {run: exec = run} = {}) {
  const now = await readNetwork(exec, host);
  if (now === null) return {mcp: null, console: null};
  const open = port => Boolean(now.forward(port)) && now.funnel(port);
  return {mcp: open(443), console: open(adminPort)};
}

async function askConsent() {
  const rl = createInterface({input: process.stdin, output: process.stdout});
  try {
    const answer = (await rl.question(t('Activer ? [O/n] ', 'Enable? [Y/n] '))).trim().toLowerCase();
    return answer === '' || ['y', 'yes', 'o', 'oui'].includes(answer);
  } finally { rl.close(); }
}

export const exitCodeFor = result => {
  if (result.ok) return result.state === 'public' || result.state === undefined ? 0 : 4;
  if (result.code === 'DECLINED') return 2;
  return result.exposure === 'possible' ? 3 : 1;
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const {values, positionals} = parseArgs({allowPositionals: true, options: {config: {type: 'string', default: '/etc/nomade/config.json'}, yes: {type: 'boolean'}, 'no-verify': {type: 'boolean'}}});
    const action = positionals[0];
    if (!['on', 'off', 'status'].includes(action)) throw Error('Usage: nomade-public.mjs on|off|status [--config /etc/nomade/config.json] [--yes] [--no-verify]');
    const target = await readTarget(values.config);
    if (action === 'on') {
      const result = await enablePublic(target, {confirm: values.yes ? async () => true : askConsent, verifyMs: values['no-verify'] ? 0 : 180000});
      if (!result.ok) console.error(result.message);
      process.exitCode = exitCodeFor(result);
    } else if (action === 'off') {
      const result = await disablePublic(target);
      process.exitCode = result.ok ? 0 : 3;
    } else {
      const status = await publicStatus(target);
      const word = value => (value === null ? 'unknown' : value ? 'public' : 'private');
      console.log(`https://${target.host}  : ${word(status.mcp)}\nhttps://${target.host}:${target.adminPort}/admin : ${word(status.console)}`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
