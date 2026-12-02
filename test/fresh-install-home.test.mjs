// Q1 (V1.0 recipe): a NEW installation built only with the product tools starts and serves
// an empty memory. nomade-init -> nomade-migrate -> nomade-init-vault -> nomade-publish-initial
// -> real app-home-connector (service account, TLS) -> public MCP/OAuth, private console,
// owner takes possession with the one-time material, zero user project + the system guide. Fictional data only.
// Needs: root, MARIADB_TEST_URL (admin of a disposable MariaDB), openssl, useradd. Otherwise skipped.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import {chmod, chown, cp, mkdir, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {request as httpsRequest} from 'node:https';
import {join} from 'node:path';
import mariadb from 'mariadb';
import {lockRealConnector} from './helpers/real-connector-lock.mjs';
import {initConfig} from '../scripts/nomade-init.mjs';
import {enablePublication} from '../scripts/nomade-enable-publication.mjs';
import {migrate} from '../scripts/nomade-migrate.mjs';
import {initVault} from '../scripts/nomade-init-vault.mjs';
import {publishInitial} from '../scripts/nomade-publish-initial.mjs';
import {totpAt} from '../src/owner-factor.mjs';
import {oauthGrantAuthority} from '../src/doc-grant-authority.mjs';
import {homeConsentNow, homeServedActivation, runOwnerCycle, writeHomeActivation, writeRunnerHeartbeat} from '../src/doc-owner-runner.mjs';
import {buildProposal} from '../src/doc-report.mjs';
import {HOME_PROPOSERS} from '../src/home-propose-profile.mjs';

const url = process.env.MARIADB_TEST_URL;
const runnable = Boolean(url) && process.getuid?.() === 0 && existsSync('/usr/bin/openssl') && existsSync('/usr/sbin/useradd');
const HOST = 'fresh-install.example.invalid', ORIGIN = 'https://' + HOST, PORT = 18445, ADMIN_PORT = 18448, DB = 'nomade_home_connector';
const here = join(import.meta.dirname, '..');
const gate = {skip: !runnable && 'needs root, MARIADB_TEST_URL, openssl and useradd', timeout: 180000};
const chatgptCallback = 'https://chatgpt.com/connector_platform_oauth_redirect';

test('fresh installation: product tools only, empty memory served, private console, one-time owner material', gate, t => installation(t, false));
test('fresh installation: first project, deposit by one client and context resumed by another without a restart', gate, t => installation(t, true));

async function installation(t, publish) {
  const root = '/var/lib/nomade-fresh-' + randomBytes(4).toString('hex');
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
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\`; DROP USER IF EXISTS '${DB}'@'127.0.0.1'`).catch(() => {});
    await admin.end().catch(() => {});
    await rm(root, {recursive: true, force: true});
  });
  try { execFileSync('id', ['nomade-fresh']); } catch { execFileSync('useradd', ['--system', '--no-create-home', '--shell', '/usr/sbin/nologin', 'nomade-fresh']); }
  const uid = Number(execFileSync('id', ['-u', 'nomade-fresh'], {encoding: 'utf8'})), gid = Number(execFileSync('id', ['-g', 'nomade-fresh'], {encoding: 'utf8'}));
  const d = {conf: join(root, 'conf'), doc: join(root, 'conf', 'documentary'), gen: join(root, 'generations'),
    index: join(root, 'index'), vault: join(root, 'vault'), app: join(root, 'app')};
  await mkdir(root, {mode: 0o755});
  for (const k of ['conf', 'doc', 'gen', 'index']) await mkdir(d[k], {mode: 0o700});

  // 1. Configuration: generic origin and private console, with no client enrolled (AUD-37).
  const {config} = await initConfig({configDir: d.conf, origin: ORIGIN, adminPort: ADMIN_PORT,
    ...(publish ? {chatgptCallback, claude: true} : {})});
  const bootstrap = JSON.parse(await readFile(join(d.conf, 'owner-bootstrap.json'), 'utf8'));

  // 2. Database: owner creates the account with the generated password, then the schema tool runs.
  await admin.query(`DROP DATABASE IF EXISTS \`${DB}\`; CREATE DATABASE \`${DB}\`; DROP USER IF EXISTS '${DB}'@'127.0.0.1'; CREATE USER '${DB}'@'127.0.0.1' IDENTIFIED BY '${config.dbPassword}'; GRANT SELECT, INSERT, UPDATE, DELETE ON \`${DB}\`.* TO '${DB}'@'127.0.0.1'`);
  const target = new URL(url); target.pathname = '/' + DB;
  await migrate(target.href);

  // 3. Empty vault + first generation (no project).
  await initVault({vault: d.vault, configDir: d.conf});
  const profile = await publishInitial({vault: d.vault, outDir: d.gen, profileFile: join(d.doc, 'documentary.json')});
  let runner = null;
  if (publish) {
    const umask = process.umask(0o077);
    try {
      runner = await enablePublication({configDir: d.conf, dataDir: root, serviceGid: gid, serviceUid: uid,
        proposers: ['chatgpt'], projectCreators: ['chatgpt']});
    } finally { process.umask(umask); }
    const installed = await stat(join(d.conf, 'config.json'));
    assert.equal(installed.gid, gid);
    assert.equal(installed.mode & 0o777, 0o640);
  }

  // 4. TLS for the origin (here a local test CA; in production a certificate for your domain).
  const sh = (cmd, args) => execFileSync(cmd, args, {stdio: 'pipe'});
  sh('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-sha256', '-subj', '/CN=NOMADE fresh CA', '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', join(root, 'ca.key'), '-out', join(root, 'ca.pem')]);
  sh('openssl', ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-subj', '/CN=' + HOST, '-keyout', join(d.conf, 'tls.key'), '-out', join(root, 'tls.csr')]);
  await writeFile(join(root, 'tls.ext'), `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:${HOST}\n`);
  sh('openssl', ['x509', '-req', '-in', join(root, 'tls.csr'), '-days', '1', '-sha256', '-CA', join(root, 'ca.pem'), '-CAkey', join(root, 'ca.key'), '-set_serial', '1', '-extfile', join(root, 'tls.ext'), '-out', join(d.conf, 'tls.pem')]);
  const ca = await readFile(join(root, 'ca.pem'));

  // 5. Service permissions: root-owned protected files readable by the service group; index owned by the service.
  for (const f of ['config.json', 'tls.pem', 'tls.key']) { await chown(join(d.conf, f), 0, gid); await chmod(join(d.conf, f), 0o640); }
  await chown(join(d.doc, 'documentary.json'), 0, gid); await chmod(join(d.doc, 'documentary.json'), 0o640);
  for (const dir of [d.conf, d.doc]) { await chown(dir, 0, gid); await chmod(dir, 0o750); }
  execFileSync('chgrp', ['-R', String(gid), d.gen]); execFileSync('chmod', ['-R', 'g+rX,o-rwx', d.gen]);
  await chown(d.index, uid, gid);
  await mkdir(d.app);
  for (const name of ['app-home-connector.mjs', 'src', 'packages', 'ui', 'node_modules', 'package.json']) await cp(join(here, name), join(d.app, name), {recursive: true});

  // 6. Start the REAL connector as the service account.
  const logs = [];
  child = spawn(process.execPath, [join(d.app, 'app-home-connector.mjs')], {uid, gid, cwd: d.app, stdio: ['ignore', 'pipe', 'pipe'],
    env: {PATH: process.env.PATH, MEMORY_HUB_MODE: 'home-connector-preview', NOMADE_HOME_CONNECTOR_DIR: d.conf, NOMADE_HOME_DOCUMENTARY_DIR: d.doc, NOMADE_HOME_CONTEXT_INDEX_DIR: d.index,
      ...(runner ? {NOMADE_HOME_REFRESH_DIR: join(root, 'refresh'), NOMADE_HOME_REFERENCE_REPO: runner.reference_repo} : {})}});
  child.stdout.on('data', b => logs.push(String(b))); child.stderr.on('data', b => logs.push(String(b)));
  const req = (port, host, path, {method = 'GET', headers = {}, body} = {}) => new Promise((resolve, reject) => {
    const r = httpsRequest({hostname: '127.0.0.1', port, path, method, servername: HOST, ca, agent: false, headers: {Host: host, ...headers}, timeout: 8000}, res => {
      const chunks = []; res.on('data', c => chunks.push(c)); res.once('end', () => resolve({status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8')}));
    });
    r.once('error', reject); r.once('timeout', () => r.destroy(Error('timeout'))); r.end(body);
  });
  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) throw Error('connector exited: ' + logs.join(''));
    if (await req(PORT, HOST, '/.well-known/oauth-protected-resource/vault/mcp').then(r => r.status === 200, () => false)) break;
    await new Promise(r => setTimeout(r, 250));
  }
  assert.ok(/ready on loopback/.test(logs.join('')), logs.join(''));

  // 7. Public surface: OAuth discovery and MCP resource, anonymous refused, no console.
  const meta = JSON.parse((await req(PORT, HOST, '/.well-known/oauth-protected-resource/vault/mcp')).text);
  assert.equal(meta.resource, ORIGIN + '/vault/mcp');
  assert.deepEqual(meta.scopes_supported, publish ? ['mcp:read'] : [], 'discovery only advertises enrolled permissions');
  assert.equal((await req(PORT, HOST, '/vault/mcp', {method: 'POST', headers: {'content-type': 'application/json'}, body: '{}'})).status, 401);
  assert.equal((await req(PORT, HOST, '/vault/mcp', {method: 'POST', headers: {'content-type': 'application/json', Authorization: 'Bearer ' + randomBytes(32).toString('base64url')}, body: '{}'})).status, 401);
  assert.equal((await req(PORT, HOST, '/admin')).status, 404);
  if (runner) {
    const pool = mariadb.createPool(runner.authorization.grants.db);
    const umask = process.umask(0o077); // Exact owner runner unit setting.
    try { await publicationRecipe({request: (path, options) => req(PORT, HOST, path, options), config, bootstrap, runner, pool, profile, child}); }
    finally { process.umask(umask); await pool.end(); }
    return;
  }

  // 8. Owner takes possession on the private console with the one-time material, sees zero user project.
  const privateHost = HOST + ':' + ADMIN_PORT, privateOrigin = 'https://' + privateHost;
  assert.equal(bootstrap.console, privateOrigin + '/admin');
  const otp = totpAt(Buffer.from(config.ownerTotpKey, 'base64url'), Math.floor(Date.now() / 30000));
  const form = new URLSearchParams({credential: bootstrap.adminCredential, otp}).toString();
  const login = await req(ADMIN_PORT, privateHost, '/admin/login', {method: 'POST', body: form, headers: {Origin: privateOrigin, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(form)}});
  assert.equal(login.status, 303, login.text.slice(0, 200));
  const cookie = login.headers['set-cookie'][0].split(';', 1)[0];
  const projects = JSON.parse((await req(ADMIN_PORT, privateHost, '/admin/api/projects', {headers: {Cookie: cookie}})).text);
  assert.equal(projects.available, true);
  assert.equal(projects.user_projects, 0, 'a new installation has no user project');
  assert.deepEqual(projects.projects.map(p => [p.id, p.kind]), [['nomade-guide', 'system']], 'only the system guide project');
  const overview = JSON.parse((await req(ADMIN_PORT, privateHost, '/admin/api/overview', {headers: {Cookie: cookie}})).text);
  assert.equal(overview.vault.commit_sha, profile.commit);
  // 9. Wrong credential refused; nothing personal anywhere in the generated configuration.
  const bad = new URLSearchParams({credential: randomBytes(32).toString('base64url'), otp}).toString();
  assert.equal((await req(ADMIN_PORT, privateHost, '/admin/login', {method: 'POST', body: bad, headers: {Origin: privateOrigin, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(bad)}})).status, 401);
  assert.ok(!JSON.stringify(config).includes(bootstrap.adminCredential));
}

async function publicationRecipe({request, config, bootstrap, runner, pool, profile, child}) {
  const cookies = new Map();
  const ask = async (path, options = {}) => {
    const Cookie = [...cookies.values()].join('; ');
    const response = await request(path, {...options, headers: {...options.headers, ...(Cookie ? {Cookie} : {})}});
    for (const header of response.headers['set-cookie'] ?? []) {
      const pair = header.split(';', 1)[0];
      cookies.set(pair.split('=', 1)[0], pair);
    }
    return response;
  };
  const postForm = (path, values) => {
    const body = new URLSearchParams(values).toString();
    return ask(path, {method: 'POST', body, headers: {...(path.startsWith('/interaction/') ? {Origin: ORIGIN} : {}),
      'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body)}});
  };
  async function authorize(clientId, redirectUri, path, scope) {
    const verifier = randomBytes(32).toString('base64url'), resource = ORIGIN + path;
    const query = new URLSearchParams({client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid ' + scope,
      resource, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: randomBytes(12).toString('hex')});
    let response = await ask('/auth?' + query);
    for (let i = 0; i < 8 && response.headers.location && !response.headers.location.startsWith(redirectUri); i++) {
      const next = new URL(response.headers.location, ORIGIN);
      response = await ask(next.pathname + next.search);
      if (response.status !== 200) continue;
      const csrf = /name="csrf" value="([a-f0-9]{64})"/.exec(response.text)?.[1];
      assert.ok(csrf, 'protected owner flow');
      const otp = /name="otp"/.test(response.text) ?
        totpAt(Buffer.from(config.ownerTotpKey, 'base64url'), Math.floor(Date.now() / 30000)) : undefined;
      response = await postForm(next.pathname + next.search, {csrf, credential: bootstrap.ownerCredential, decision: 'allow', ...(otp ? {otp} : {})});
    }
    assert.ok(response.headers.location?.startsWith(redirectUri), 'owner completed the OAuth flow');
    const code = new URL(response.headers.location).searchParams.get('code');
    assert.ok(code);
    const token = await postForm('/token', {grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirectUri, code_verifier: verifier, resource});
    assert.equal(token.status, 200, token.text);
    return JSON.parse(token.text).access_token;
  }
  async function mcp(path, bearer, name, args) {
    const body = JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name, arguments: args}});
    const answer = await ask(path, {method: 'POST', body, headers: {Authorization: 'Bearer ' + bearer, 'content-type': 'application/json',
      'content-length': Buffer.byteLength(body), Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18'}});
    assert.equal(answer.status, 200, answer.text);
    const result = JSON.parse(answer.text).result;
    assert.ok(result && !result.isError, answer.text);
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  }
  const reportPath = '/vault/propose/mcp', readPath = '/vault/mcp';
  const proposer = HOME_PROPOSERS.chatgpt, reader = config.claudeClient;
  const getProposer = () => authorize(proposer.client, chatgptCallback, reportPath, 'mcp:propose');
  const getReader = () => authorize(reader.clientId, reader.redirectUri, readPath, 'mcp:read');
  const n0 = bearer => mcp(readPath, bearer, 'vault_bootstrap_memory', {mode: 'project_map'});
  const stateFile = runner.home.refresh_state;
  const served = () => homeServedActivation(stateFile);
  const reload = ({candidateDir, pin}) => writeHomeActivation({profileFile: runner.home.profile_file, orderFile: runner.home.order_file,
    candidateDir, pin, gid: runner.service_gid, servedActivation: served, signal: () => child.kill('SIGUSR2')});
  const cycle = async () => {
    const result = await runOwnerCycle({
      dirs: {vaultRoot: runner.vault, exportDir: runner.export_dir, stateDir: runner.state_dir, releasesDir: runner.releases_dir,
        runnerDir: runner.runner_dir, serviceGid: runner.service_gid, referenceRepo: runner.reference_repo},
      base: {dir: runner.base_dir, pin: runner.base_pin}, policy: JSON.parse(await readFile(runner.policy, 'utf8')),
      exportStep: () => execFileSync(runner.export_command[0], runner.export_command.slice(1), {stdio: 'pipe'}),
      authorization: oauthGrantAuthority({pool, consentNow: homeConsentNow(stateFile)}), reload,
      confirm: {served, timeoutMs: 30000, intervalMs: 250, resend: reload}, vaultAuthorization: runner.vault_authorization
    });
    await writeRunnerHeartbeat({file: runner.heartbeat_file, status: result.status, gid: runner.service_gid});
    return result;
  };
  const firstMap = await n0(await getReader());
  assert.equal(firstMap.commit_sha, profile.commit);
  assert.deepEqual(firstMap.projects.map(project => project.id), ['nomade-guide']);
  const project = 'atelier-vierge';
  const draft = await mcp(reportPath, await getProposer(), 'project_init', {project_id: project, name: 'Atelier de recette',
    objective: 'Qualifier un prototype de lumière ambre.', base_commit_sha: profile.commit, idempotency_key: 'atelier-vierge-init'});
  assert.equal(draft.status, 'draft');
  const created = await cycle();
  assert.equal(created.status, 'active');
  assert.equal(created.applied, 1);

  const policy = JSON.parse(await readFile(runner.policy, 'utf8'));
  policy.projects[project] = {reports_dir: '01_Inbox/AI_Reports/' + project + '/'};
  policy.agents[proposer.agent] = {projects: [project], max_per_day: 10, max_bytes_per_day: 65536};
  policy.publication.projects = [project];
  await writeFile(runner.policy, JSON.stringify(policy));
  const start = Date.now(), marker = 'Le filtre cobalt est validé sur le banc.';
  const report = buildProposal({schema_version: 1, project_id: project, mission: 'FIXTURE-MISSION', revision: 1,
    at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), source_ref: 'fixture://fresh-install', summary: marker},
  {agent: proposer.agent, baseCommit: created.commit});
  const proposal = await mcp(reportPath, await getProposer(), 'vault_propose_note', report);
  assert.equal(proposal.status, 'draft');
  const published = await cycle();
  assert.equal(published.status, 'active');
  const bearer = await getReader();
  const map = await n0(bearer);
  assert.equal(map.commit_sha, published.commit);
  assert.ok(map.projects.some(item => item.id === project));
  const resumed = await mcp(readPath, bearer, 'project_resume', {project_id: project, question: 'Quel filtre a été validé ?', budget: 2500});
  assert.match(JSON.stringify(resumed), /filtre cobalt est validé/);
  assert.equal(child.exitCode, null, 'the original connector process is serving the publication');
  assert.ok(Date.now() - start < 20 * 60 * 1000, 'deposit to cross-client resume took less than 20 minutes');
}
