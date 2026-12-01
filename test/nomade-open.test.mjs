// Regression tests for scripts/nomade-open.mjs:
// - Tailscale Funnel TCP false positive on port 8443 (TCP accepts, closes before TLS) -> MUST return false
// - Real HTTPS NOMADE console response with valid cert & hostname -> returns true
// - Untrusted / wrong-host TLS -> returns false (never disables TLS verification)
// - CLI port conflict & unreachable server produce clear French error messages
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createServer as createTcpServer} from 'node:net';
import {createServer as createHttpsServer} from 'node:https';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {probeHttpsConsole, probeTcp, shortcutContent, validateHost, validateSsh, validateTargetUrl} from '../scripts/nomade-open.mjs';

test('probeHttpsConsole rejects Tailscale Funnel TCP false positive (accepts TCP, resets on TLS)', async t => {
  const srv = createTcpServer(sock => {
    sock.once('data', () => sock.destroy());
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => srv.close(r)));
  const {port} = srv.address();

  // TCP itself IS open (the exact bug that fooled the old probeTcp check)
  assert.equal(await probeTcp('127.0.0.1', port, 1000), true);
  // Strict HTTPS probe MUST return false
  assert.equal(await probeHttpsConsole({host: 'nomade.example.invalid', connectHost: '127.0.0.1', port, timeoutMs: 1500}), false);
});

test('probeHttpsConsole validates TLS cert, hostname, and NOMADE headers', {skip: !existsSync('/usr/bin/openssl') && 'openssl required'}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'nomade-open-tls-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const host = 'console-test.example.invalid';
  const sh = args => execFileSync('openssl', args, {stdio: 'pipe'});
  sh(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-sha256', '-subj', '/CN=Test CA', '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', join(dir, 'ca.key'), '-out', join(dir, 'ca.pem')]);
  sh(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-subj', '/CN=' + host, '-keyout', join(dir, 'tls.key'), '-out', join(dir, 'tls.csr')]);
  writeFileSync(join(dir, 'ext'), `basicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:${host}\n`);
  sh(['x509', '-req', '-in', join(dir, 'tls.csr'), '-days', '1', '-sha256', '-CA', join(dir, 'ca.pem'), '-CAkey', join(dir, 'ca.key'), '-set_serial', '1', '-extfile', join(dir, 'ext'), '-out', join(dir, 'tls.pem')]);

  const ca = readFileSync(join(dir, 'ca.pem'));
  const srv = createHttpsServer({key: readFileSync(join(dir, 'tls.key')), cert: readFileSync(join(dir, 'tls.pem'))}, (req, res) => {
    res.writeHead(200, {'X-Frame-Options': 'DENY', 'Content-Type': 'text/html'});
    res.end('<title>Connexion — NOMADE</title>');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => srv.close(r)));
  const {port} = srv.address();

  assert.equal(await probeHttpsConsole({host, connectHost: '127.0.0.1', port, ca}), true);
  // Untrusted CA rejected (TLS verification never disabled)
  assert.equal(await probeHttpsConsole({host, connectHost: '127.0.0.1', port}), false);
  // Wrong hostname rejected
  assert.equal(await probeHttpsConsole({host: 'other.example.invalid', connectHost: '127.0.0.1', port, ca}), false);
});

test('nomade-open CLI reports clear port conflict and unreachable errors', async t => {
  const srv = createTcpServer(sock => sock.once('data', () => sock.destroy()));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => srv.close(r)));
  const {port} = srv.address();

  const conflict = spawnSync(process.execPath, ['scripts/nomade-open.mjs', '--host', 'conflict.example.invalid', '--port', String(port), '--no-open'], {encoding: 'utf8'});
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /Conflit de port local/);

  const unreach = spawnSync(process.execPath, ['scripts/nomade-open.mjs', '--host', 'unreachable.example.invalid', '--port', String(port === 18498 ? 18497 : 18498), '--no-open'], {encoding: 'utf8'});
  assert.equal(unreach.status, 1);
  assert.match(unreach.stderr, /inaccessible directement en HTTPS/);
});

test('launcher arguments are strictly validated: no option injection into ssh, browser or shortcuts', () => {
  assert.equal(validateHost('Nomade.Tail0.ts.net'), 'nomade.tail0.ts.net');
  for (const bad of ['-oProxyCommand=x', 'a b', 'h.ts.net;x', 'a"b', '1.2.3.4', '', 'x'.repeat(64) + '.net']) assert.throws(() => validateHost(bad), /invalide/, bad);
  assert.equal(validateSsh(null), null);
  for (const ok of ['admin@192.168.1.10', 'nas.local', 'u_1@nas.lan']) assert.equal(validateSsh(ok), ok);
  for (const bad of ['-oProxyCommand=x', 'u@-oX', '-l@h', 'a b@h', 'u@h;x', 'u@h x', 'u@h\n']) assert.throws(() => validateSsh(bad), /SSH invalide/, bad);
  assert.equal(validateTargetUrl(undefined, 'h.ts.net', 8443), 'https://h.ts.net:8443');
  assert.equal(validateTargetUrl('https://h.ts.net:8443/admin/setup?token=x', 'h.ts.net', 8443), 'https://h.ts.net:8443/admin/setup?token=x');
  for (const bad of ['http://h.ts.net:8443/', 'https://other.ts.net:8443/', 'https://h.ts.net:9443/', 'https://u@h.ts.net:8443/', '--x']) assert.throws(() => validateTargetUrl(bad, 'h.ts.net', 8443), /url/, bad);
});

test('desktop shortcuts quote every argument for their own format and refuse unsafe launcher paths', () => {
  const args = {host: 'h.ts.net', port: 8443, ssh: 'u@10.0.0.2'};
  const win = shortcutContent('win32', {...args, launcher: 'C:\\Users\\Ana Lee\\.nomade\\nomade-open.mjs'});
  assert.equal(win.name, 'NOMADE.cmd');
  assert.match(win.text, /node "C:\\Users\\Ana Lee\\.nomade\\nomade-open.mjs" "--host" "h.ts.net" "--port" "8443" "--ssh" "u@10.0.0.2"\r\n/);
  for (const bad of ['C:\\a%PATH%\\n.mjs', 'C:\\a"&calc\\n.mjs', 'C:\\a^b\\n.mjs']) assert.throws(() => shortcutContent('win32', {...args, launcher: bad}), /raccourci Windows/);
  const mac = shortcutContent('darwin', {...args, launcher: "/Users/o'b $(x)/.nomade/nomade-open.mjs"});
  assert.equal(mac.text, "#!/bin/sh\nexec node '/Users/o'\\''b $(x)/.nomade/nomade-open.mjs' '--host' 'h.ts.net' '--port' '8443' '--ssh' 'u@10.0.0.2'\n");
  const lin = shortcutContent('linux', {...args, launcher: '/home/a $b%c`d"e\\f/n.mjs'});
  assert.match(lin.text, /^Exec=node "\/home\/a \\\\\$b%%c\\\\`d\\\\"e\\\\\\\\f\/n\.mjs" "--host" "h\.ts\.net"/m);
  assert.throws(() => shortcutContent('linux', {...args, launcher: '/x\nExec=evil'}), /raccourci/);
  // Unvalidated values never reach a shortcut.
  assert.throws(() => shortcutContent('linux', {...args, launcher: '/n.mjs', host: 'h" --x'}), /invalide/);
  assert.throws(() => shortcutContent('darwin', {...args, launcher: '/n.mjs', ssh: '-oProxyCommand=x'}), /SSH invalide/);
});

test('nomade-open CLI refuses injected arguments before any network, file or browser action', t => {
  const home = mkdtempSync(join(tmpdir(), 'nomade-open-home-'));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const env = {...process.env, HOME: home, USERPROFILE: home};
  for (const extra of [['--host=-oProxyCommand=x'], ['--host', 'h.example.invalid', '--ssh=-oProxyCommand=x'], ['--host', 'h.example.invalid', '--url', 'https://evil.example.invalid:8443/']]) {
    const r = spawnSync(process.execPath, ['scripts/nomade-open.mjs', ...extra, '--no-open'], {encoding: 'utf8', env});
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /invalide|--url/);
    assert.equal(existsSync(join(home, '.nomade', 'client.json')), false);
  }
});
