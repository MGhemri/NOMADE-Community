// Starts the REAL NOMADE Home connector (service account, TLS, real MariaDB) on loopback for
// recipes. Same build steps as test/fresh-install-home.test.mjs, with the enrolled clients as
// parameters. Fictional data only. Needs root, MARIADB_TEST_URL, openssl and useradd.
import {execFileSync, spawn} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import {chmod, chown, cp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {request as httpsRequest} from 'node:https';
import {join} from 'node:path';
import mariadb from 'mariadb';
import {lockRealConnector} from './real-connector-lock.mjs';
import {initConfig} from '../../scripts/nomade-init.mjs';
import {migrate} from '../../scripts/nomade-migrate.mjs';
import {initVault} from '../../scripts/nomade-init-vault.mjs';
import {publishInitial} from '../../scripts/nomade-publish-initial.mjs';
import {totpAt} from '../../src/owner-factor.mjs';

const url = process.env.MARIADB_TEST_URL;
export const realConnectorRunnable = Boolean(url) && process.getuid?.() === 0 && existsSync('/usr/bin/openssl') && existsSync('/usr/sbin/useradd');
export const realConnectorGate = {skip: !realConnectorRunnable && 'needs root, MARIADB_TEST_URL, openssl and useradd', timeout: 240000};
const here = join(import.meta.dirname, '..', '..');

export async function startRealConnector(t, {claude = false, antigravity = false, chatgptCallback, host = 'recipe.example.invalid', port = 18445, adminPort = 18468, db = 'nomade_home_connector', account = 'nomade-recipe'} = {}) {
  const origin = 'https://' + host;
  const root = '/var/lib/nomade-recipe-' + randomBytes(4).toString('hex');
  const u = new URL(url);
  const admin = await mariadb.createConnection({host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), multipleStatements: true});
  await lockRealConnector(admin);
  let child = null;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
    await admin.query(`DROP DATABASE IF EXISTS \`${db}\`; DROP USER IF EXISTS '${db}'@'127.0.0.1'`).catch(() => {});
    await admin.end().catch(() => {});
    await rm(root, {recursive: true, force: true});
  });
  try { execFileSync('id', [account]); } catch { execFileSync('useradd', ['--system', '--no-create-home', '--shell', '/usr/sbin/nologin', account]); }
  const uid = Number(execFileSync('id', ['-u', account], {encoding: 'utf8'})), gid = Number(execFileSync('id', ['-g', account], {encoding: 'utf8'}));
  const d = {conf: join(root, 'conf'), doc: join(root, 'conf', 'documentary'), gen: join(root, 'generations'), index: join(root, 'index'), vault: join(root, 'vault'), app: join(root, 'app'), journal: join(root, 'journal')};
  await mkdir(root, {mode: 0o755});
  for (const k of ['conf', 'doc', 'gen', 'index']) await mkdir(d[k], {mode: 0o700});

  const {config} = await initConfig({configDir: d.conf, origin, adminPort, claude, antigravity, ...(chatgptCallback ? {chatgptCallback} : {})});
  const bootstrap = JSON.parse(await readFile(join(d.conf, 'owner-bootstrap.json'), 'utf8'));
  await admin.query(`DROP DATABASE IF EXISTS \`${db}\`; CREATE DATABASE \`${db}\`; DROP USER IF EXISTS '${db}'@'127.0.0.1'; CREATE USER '${db}'@'127.0.0.1' IDENTIFIED BY '${config.dbPassword}'; GRANT SELECT, INSERT, UPDATE, DELETE ON \`${db}\`.* TO '${db}'@'127.0.0.1'`);
  const target = new URL(url); target.pathname = '/' + db;
  await migrate(target.href);
  await initVault({vault: d.vault, configDir: d.conf});
  const profile = await publishInitial({vault: d.vault, outDir: d.gen, profileFile: join(d.doc, 'documentary.json')});

  const sh = (cmd, args) => execFileSync(cmd, args, {stdio: 'pipe'});
  sh('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-sha256', '-subj', '/CN=NOMADE recipe CA', '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', join(root, 'ca.key'), '-out', join(root, 'ca.pem')]);
  sh('openssl', ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-subj', '/CN=' + host, '-keyout', join(d.conf, 'tls.key'), '-out', join(root, 'tls.csr')]);
  await writeFile(join(root, 'tls.ext'), `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:${host}\n`);
  sh('openssl', ['x509', '-req', '-in', join(root, 'tls.csr'), '-days', '1', '-sha256', '-CA', join(root, 'ca.pem'), '-CAkey', join(root, 'ca.key'), '-set_serial', '1', '-extfile', join(root, 'tls.ext'), '-out', join(d.conf, 'tls.pem')]);
  const ca = await readFile(join(root, 'ca.pem'));

  for (const f of ['config.json', 'tls.pem', 'tls.key']) { await chown(join(d.conf, f), 0, gid); await chmod(join(d.conf, f), 0o640); }
  await chown(join(d.doc, 'documentary.json'), 0, gid); await chmod(join(d.doc, 'documentary.json'), 0o640);
  for (const dir of [d.conf, d.doc]) { await chown(dir, 0, gid); await chmod(dir, 0o750); }
  execFileSync('chgrp', ['-R', String(gid), d.gen]); execFileSync('chmod', ['-R', 'g+rX,o-rwx', d.gen]);
  await chown(d.index, uid, gid);
  await mkdir(d.app);
  for (const name of ['app-home-connector.mjs', 'src', 'packages', 'ui', 'node_modules', 'package.json']) await cp(join(here, name), join(d.app, name), {recursive: true});

  const logs = [];
  child = spawn(process.execPath, [join(d.app, 'app-home-connector.mjs')], {uid, gid, cwd: d.app, stdio: ['ignore', 'pipe', 'pipe'],
    env: {PATH: process.env.PATH, MEMORY_HUB_MODE: 'home-connector-preview', NOMADE_HOME_CONNECTOR_DIR: d.conf, NOMADE_HOME_DOCUMENTARY_DIR: d.doc, NOMADE_HOME_CONTEXT_INDEX_DIR: d.index}});
  child.stdout.on('data', b => logs.push(String(b))); child.stderr.on('data', b => logs.push(String(b)));

  const req = (toPort, hostHeader, path, {method = 'GET', headers = {}, body} = {}) => new Promise((resolve, reject) => {
    const r = httpsRequest({hostname: '127.0.0.1', port: toPort, path, method, servername: host, ca, agent: false, headers: {Host: hostHeader, ...headers}, timeout: 8000}, res => {
      const chunks = []; res.on('data', c => chunks.push(c)); res.once('end', () => resolve({status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8')}));
    });
    r.once('error', reject); r.once('timeout', () => r.destroy(Error('timeout'))); r.end(body);
  });
  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) throw Error('connector exited: ' + logs.join(''));
    if (await req(port, host, '/.well-known/oauth-protected-resource/vault/mcp').then(r => r.status === 200, () => false)) break;
    await new Promise(r => setTimeout(r, 250));
  }
  if (!/ready on loopback/.test(logs.join(''))) throw Error('connector not ready: ' + logs.join(''));

  const publicRequest = (path, options) => req(port, host, path, options);
  const consoleRequest = (path, options) => req(adminPort, `${host}:${adminPort}`, path, options);

  // OAuth 2.1 authorization code + PKCE S256 with the owner's real login (password credential + TOTP) and consent.
  // The owner session persists between authorizations, like in a browser (a TOTP code cannot be replayed);
  // `fresh` starts from a logged-out browser.
  const ownerSession = new Map();
  async function authorize({clientId, redirectUri, path = '/vault/mcp', scope = 'mcp:read', decision = 'allow', badCredential = false, fresh = false}) {
    const cookies = fresh || badCredential ? new Map() : ownerSession;
    const ask = async (p, options = {}) => {
      const Cookie = [...cookies.values()].join('; ');
      const response = await publicRequest(p, {...options, headers: {...options.headers, ...(Cookie ? {Cookie} : {})}});
      for (const header of response.headers['set-cookie'] ?? []) { const pair = header.split(';', 1)[0]; cookies.set(pair.split('=', 1)[0], pair); }
      return response;
    };
    const postForm = (p, values) => {
      const body = new URLSearchParams(values).toString();
      return ask(p, {method: 'POST', body, headers: {...(p.startsWith('/interaction/') ? {Origin: origin} : {}), 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body)}});
    };
    const verifier = randomBytes(32).toString('base64url'), resource = origin + path;
    const query = new URLSearchParams({client_id: clientId, redirect_uri: redirectUri, response_type: 'code',
      scope: [...new Set(['openid', ...scope.split(/\s+/)])].join(' '), resource,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: randomBytes(12).toString('hex')});
    let response = await ask('/auth?' + query);
    const pages = [];
    for (let i = 0; i < 8 && response.headers.location && !response.headers.location.startsWith(redirectUri); i++) {
      const next = new URL(response.headers.location, origin);
      response = await ask(next.pathname + next.search);
      if (response.status !== 200) continue;
      pages.push(response.text);
      const csrf = /name="csrf" value="([a-f0-9]{64})"/.exec(response.text)?.[1];
      if (!csrf) throw Error('owner flow page without CSRF token');
      const otp = /name="otp"/.test(response.text) ? totpAt(Buffer.from(config.ownerTotpKey, 'base64url'), Math.floor(Date.now() / 30000)) : undefined;
      response = await postForm(next.pathname + next.search, {csrf, credential: badCredential ? randomBytes(32).toString('base64url') : bootstrap.ownerCredential, decision, ...(otp ? {otp} : {})});
      pages.push(response.text);
    }
    const location = response.headers.location;
    if (!location?.startsWith(redirectUri)) return {completed: false, status: response.status, pages};
    const returned = new URL(location).searchParams;
    if (returned.get('error')) return {completed: true, error: returned.get('error'), pages};
    const code = returned.get('code');
    const token = await postForm('/token', {grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirectUri, code_verifier: verifier, resource});
    const body = JSON.parse(token.text);
    return {completed: true, tokenStatus: token.status, accessToken: body.access_token, refreshToken: body.refresh_token, scope: body.scope, pages, tokenBody: body, postForm};
  }

  // The server rate-limits MCP calls globally (20 per second): pace like a real client, never burst.
  let lastRpc = 0;
  async function rpc(path, bearer, method, params) {
    const wait = 80 - (Date.now() - lastRpc);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    lastRpc = Date.now();
    const body = JSON.stringify({jsonrpc: '2.0', id: 1, method, params});
    const answer = await publicRequest(path, {method: 'POST', body, headers: {...(bearer ? {Authorization: 'Bearer ' + bearer} : {}), 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18'}});
    let parsed = null;
    try { parsed = JSON.parse(answer.text); } catch { /* event-stream or error body */ }
    return {status: answer.status, headers: answer.headers, text: answer.text, parsed};
  }
  async function tool(path, bearer, name, args) {
    const answer = await rpc(path, bearer, 'tools/call', {name, arguments: args});
    const result = answer.parsed?.result;
    return {status: answer.status, isError: result?.isError === true || !result, data: result ? (result.structuredContent ?? (result.content?.[0]?.text ? JSON.parse(result.content[0].text) : null)) : null, text: answer.text};
  }

  // Owner revocation (nomade-owner-grants path): immediate and durable.
  async function revokeClient(clientId) {
    await mkdir(d.journal, {recursive: true, mode: 0o700});
    const file = join(root, 'grants.json');
    await writeFile(file, JSON.stringify({db: {host: u.hostname, port: Number(u.port || 3306), user: db, password: config.dbPassword, database: db}, encryption_key: config.encryptionKey, journal_dir: d.journal}), {mode: 0o600});
    return JSON.parse(execFileSync(process.execPath, [join(here, 'scripts', 'nomade-owner-grants.mjs'), '--config', file, 'revoke', '--client', clientId], {encoding: 'utf8'}));
  }

  return {host, origin, port, adminPort, config, bootstrap, profile, ca, root, publicRequest, consoleRequest, authorize, rpc, tool, revokeClient, child, logs};
}
