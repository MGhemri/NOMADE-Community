import test from 'node:test';
import assert from 'node:assert/strict';
import {chmod, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {FUNNEL_PORTS, enablePublic, disablePublic, publicStatus, readTarget} from '../scripts/nomade-public.mjs';

const target = {host: 'nomade.example.invalid', adminPort: 8443};
const quiet = () => {};
const noWait = () => Promise.resolve();

function fakeRun(script) {
  const calls = [];
  const run = async (command, args) => { calls.push([command, ...args].join(' ')); return script(args, calls.length); };
  return {run, calls};
}

test('reads the host and console port from the server configuration, nothing else', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pub-'));
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify({origin: 'https://nomade.example.invalid', adminUi: {privatePort: 8443}, dbPassword: 'x'.repeat(48)}));
  assert.deepEqual(await readTarget(path), target);
  await writeFile(path, JSON.stringify({origin: 'https://nomade.example.invalid', adminUi: {privatePort: 9000}}));
  await assert.rejects(readTarget(path), /443, 8443 or 10000/);
  assert.deepEqual(FUNNEL_PORTS, [443, 8443, 10000]);
});

test('on: publishes the MCP address on 443 and the console on its port, after consent', async () => {
  const {run, calls} = fakeRun(() => ({code: 0, out: ''}));
  const result = await enablePublic(target, {run, confirm: async () => true, probe: async () => ({ok: true}), log: quiet, sleep: noWait});
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [
    'tailscale funnel --bg --tcp 443 tcp://127.0.0.1:18445',
    'tailscale funnel --bg --tcp 8443 tcp://127.0.0.1:8443']);
});

test('on: declined consent changes nothing', async () => {
  const {run, calls} = fakeRun(() => ({code: 0, out: ''}));
  const result = await enablePublic(target, {run, confirm: async () => false, probe: async () => ({ok: true}), log: quiet, sleep: noWait});
  assert.deepEqual([result.ok, result.code], [false, 'DECLINED']);
  assert.deepEqual(calls, []);
});

test('on: waits for Funnel to be allowed on the tailnet, shows the link once, then succeeds', async () => {
  const lines = [];
  const {run, calls} = fakeRun((args, n) => n <= 2
    ? {code: 1, out: 'Funnel is not enabled on your tailnet.\nTo enable, visit:\n\n\thttps://login.tailscale.com/f/funnel?node=n123\n'}
    : {code: 0, out: ''});
  const result = await enablePublic(target, {run, confirm: async () => true, probe: async () => ({ok: true}), log: line => lines.push(line), sleep: noWait});
  assert.equal(result.ok, true);
  assert.equal(lines.filter(l => l.includes('https://login.tailscale.com/f/funnel?node=n123')).length, 1);
  assert.equal(calls.length, 4);
});

test('on: gives up with the reason when Funnel is never enabled', async () => {
  const {run} = fakeRun(() => ({code: 1, out: 'Funnel is not enabled on your tailnet.\nhttps://login.tailscale.com/f/funnel?node=n1'}));
  const result = await enablePublic(target, {run, confirm: async () => true, probe: async () => ({ok: true}), log: quiet, sleep: noWait, funnelWaitMs: 0});
  assert.deepEqual([result.ok, result.code], [false, 'FUNNEL_NOT_ENABLED']);
});

test('on: an unknown Tailscale error is reported without leaking the full output', async () => {
  const {run} = fakeRun(() => ({code: 1, out: 'boom\n' + 'x'.repeat(5000)}));
  const result = await enablePublic(target, {run, confirm: async () => true, probe: async () => ({ok: true}), log: quiet, sleep: noWait});
  assert.deepEqual([result.ok, result.code], [false, 'TAILSCALE_FAILED']);
  assert.ok(result.message.length < 400);
});

test('on: public DNS not ready yet is a warning, not a failure', async () => {
  const {run} = fakeRun(() => ({code: 0, out: ''}));
  const result = await enablePublic(target, {run, confirm: async () => true, probe: async () => ({ok: false}), log: quiet, sleep: noWait, verifyMs: 0});
  assert.equal(result.ok, true);
  assert.equal(result.verified, false);
});

test('off: removes both public mappings then restores the private console', async () => {
  const {run, calls} = fakeRun(() => ({code: 0, out: ''}));
  const result = await disablePublic(target, {run, log: quiet});
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [
    'tailscale funnel --tcp=443 tcp://127.0.0.1:18445 off',
    'tailscale funnel --tcp=8443 tcp://127.0.0.1:8443 off',
    'tailscale serve --bg --tcp=8443 tcp://127.0.0.1:8443']);
});

test('status: reports which addresses are public', async () => {
  const json = JSON.stringify({TCP: {443: {TCPForward: '127.0.0.1:18445'}, 8443: {TCPForward: '127.0.0.1:8443'}}, AllowFunnel: {'nomade.example.invalid:443': true, 'nomade.example.invalid:8443': true}});
  const {run} = fakeRun(() => ({code: 0, out: json}));
  assert.deepEqual(await publicStatus(target, {run}), {mcp: true, console: true});
  const none = fakeRun(() => ({code: 0, out: '{}'}));
  assert.deepEqual(await publicStatus(target, {run: none.run}), {mcp: false, console: false});
});

test('the command line works end to end with a Tailscale stand-in', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pubcli-'));
  const bin = join(dir, 'bin');
  await import('node:fs/promises').then(fs => fs.mkdir(bin));
  await writeFile(join(bin, 'tailscale'), `#!/bin/sh\necho "$@" >> "${dir}/calls.log"\n`);
  await chmod(join(bin, 'tailscale'), 0o755);
  const config = join(dir, 'config.json');
  await writeFile(config, JSON.stringify({origin: 'https://nomade.example.invalid', adminUi: {privatePort: 8443}}));
  const script = new URL('../scripts/nomade-public.mjs', import.meta.url).pathname;
  const on = spawnSync('node', [script, 'on', '--config', config, '--yes', '--no-verify'], {encoding: 'utf8', env: {...process.env, PATH: `${bin}:${process.env.PATH}`, LANG: 'en_US.UTF-8'}});
  assert.equal(on.status, 0, on.stdout + on.stderr);
  assert.match(await readFile(join(dir, 'calls.log'), 'utf8'), /funnel --bg --tcp 443 tcp:\/\/127\.0\.0\.1:18445\nfunnel --bg --tcp 8443 tcp:\/\/127\.0\.0\.1:8443\n/);
  assert.match(on.stdout, /https:\/\/nomade\.example\.invalid\/?\b/);
  const bad = spawnSync('node', [script, 'sideways', '--config', config], {encoding: 'utf8'});
  assert.equal(bad.status, 1);
});
