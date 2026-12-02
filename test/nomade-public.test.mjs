// Transactional opening of the public address, against a stateful Tailscale stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import {chmod, mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fakeTailscale, target} from './helpers/fake-tailscale.mjs';
import {FUNNEL_PORTS, disablePublic, enablePublic, exitCodeFor, publicStatus, readTarget} from '../scripts/nomade-public.mjs';

const quiet = () => {};
const noWait = () => Promise.resolve();
const NOT_ENABLED = 'Funnel is not enabled on your tailnet.\nTo enable, visit:\n\n\thttps://login.tailscale.com/f/funnel?node=n123\n';

const publicNow = {state: 'public', checks: []};
const options = (fake, extra = {}) => ({run: fake.run, confirm: async () => true, check: async () => publicNow, probeLocal: fake.probeLocal, log: quiet, sleep: noWait, funnelWaitMs: 0, verifyMs: 0, ...extra});
const pristine = () => ({TCP: {8443: {TCPForward: '127.0.0.1:8443'}}, AllowFunnel: {}});

test('reads the host and console port from the server configuration, nothing else', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pub-'));
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify({origin: 'https://nomade.example.invalid', adminUi: {privatePort: 8443}, dbPassword: 'x'.repeat(48)}));
  assert.deepEqual(await readTarget(path), target);
  await writeFile(path, JSON.stringify({origin: 'https://nomade.example.invalid', adminUi: {privatePort: 9000}}));
  await assert.rejects(readTarget(path), /443, 8443 or 10000/);
  assert.deepEqual(FUNNEL_PORTS, [443, 8443, 10000]);
});

test('on: verified public access is the only exit code 0; the MCP and console ports are both published', async () => {
  const fake = fakeTailscale();
  const result = await enablePublic(target, options(fake, {verifyMs: 60000}));
  assert.deepEqual([result.ok, result.state, result.verified, exitCodeFor(result)], [true, 'public', true, 0]);
  assert.deepEqual(fake.mutating(), ['funnel --bg --tcp 443 tcp://127.0.0.1:18445', 'funnel --bg --tcp 8443 tcp://127.0.0.1:8443']);
  assert.deepEqual(await publicStatus(target, {run: fake.run}), {mcp: true, console: true});
});

test('on: declined consent, unreadable state and foreign configuration change nothing', async () => {
  let fake = fakeTailscale();
  assert.equal(exitCodeFor(await enablePublic(target, options(fake, {confirm: async () => false}))), 2);
  assert.deepEqual(fake.calls, []);
  fake = fakeTailscale({unreadable: true});
  let result = await enablePublic(target, options(fake));
  assert.deepEqual([result.code, result.exposure, exitCodeFor(result)], ['SNAPSHOT_FAILED', 'possible', 3]);
  assert.deepEqual(fake.mutating(), []);
  fake = fakeTailscale({initial: {443: '127.0.0.1:9999', 8443: '127.0.0.1:8443'}});
  result = await enablePublic(target, options(fake));
  assert.deepEqual([result.code, result.exposure], ['EXISTING_CONFIG', 'none']);
  assert.deepEqual(fake.mutating(), []);
  assert.deepEqual(fake.state.TCP[443], {TCPForward: '127.0.0.1:9999'});
});

test('transaction: a failure on the second port restores the exact previous state and verifies it', async () => {
  const lines = [];
  const fake = fakeTailscale({failFunnel: {2: 'some tailscale failure'}});
  const result = await enablePublic(target, options(fake, {log: line => lines.push(line)}));
  assert.deepEqual([result.ok, result.code, result.exposure, exitCodeFor(result)], [false, 'TAILSCALE_FAILED', 'none', 1]);
  assert.deepEqual(fake.state, pristine(), 'back to the private console only, nothing public');
  assert.deepEqual(result.rollback, {restored: true, exposed: false, privateOk: true});
  assert.match(lines.join('\n'), /Rollback verified/);
});

test('transaction: Funnel never enabled on the tailnet rolls back too', async () => {
  const fake = fakeTailscale({failFunnel: {1: NOT_ENABLED}});
  const result = await enablePublic(target, options(fake));
  assert.deepEqual([result.code, result.exposure], ['FUNNEL_NOT_ENABLED', 'none']);
  assert.deepEqual(fake.state, pristine());
});

test('transaction: a rollback that does not work is never reported as private', async () => {
  const lines = [];
  const fake = fakeTailscale({failFunnel: {2: 'boom'}, failOff: true});
  const result = await enablePublic(target, options(fake, {log: line => lines.push(line)}));
  assert.deepEqual([result.ok, result.exposure, exitCodeFor(result)], [false, 'possible', 3]);
  assert.equal(result.rollback.exposed, true);
  const text = lines.join('\n');
  assert.match(text, /WARNING: the rollback could not be verified/);
  assert.doesNotMatch(text, /Rollback verified|stays private|nothing is public/i);
  assert.equal(fake.state.AllowFunnel['nomade.example.invalid:443'], true, 'the exposure really remains in this scenario');
});

test('transaction: when "off" fails but a reset works, the previous state is still restored and verified', async () => {
  const fake = fakeTailscale({failFunnel: {2: 'boom'}});
  const original = fake.run;
  const offBroken = async (command, args) => (/ off$/.test(args.join(' ')) ? {code: 1, out: 'cannot turn off'} : original(command, args));
  const result = await enablePublic(target, options({...fake, run: offBroken}));
  assert.deepEqual([result.exposure, exitCodeFor(result)], ['none', 1]);
  assert.deepEqual(fake.state, pristine());
});

test('transaction: an unreadable state after the rollback means exposure is possible, not private', async () => {
  const fake = fakeTailscale({failFunnel: {2: 'boom'}});
  const original = fake.run;
  let reads = 0;
  const flaky = async (command, args) => (args.join(' ') === 'serve status --json' && ++reads > 1 ? {code: 1, out: 'daemon down'} : original(command, args));
  const result = await enablePublic(target, options({...fake, run: flaky}));
  assert.deepEqual([result.exposure, result.rollback.exposed, exitCodeFor(result)], ['possible', null, 3]);
});

test('transaction: the private console must still answer after the rollback', async () => {
  const fake = fakeTailscale({failFunnel: {2: 'boom'}, privateConsoleDown: true});
  const result = await enablePublic(target, options(fake));
  assert.deepEqual([result.rollback.restored, result.rollback.exposed, result.rollback.privateOk, result.exposure, exitCodeFor(result)], [true, false, false, 'possible', 3]);
});

test('transaction: a Funnel flag left behind by "off" is cleared with a reset and the private mapping rebuilt', async () => {
  const fake = fakeTailscale({failFunnel: {2: 'boom'}, stickyFlag: true});
  const result = await enablePublic(target, options(fake));
  assert.deepEqual([result.exposure, exitCodeFor(result)], ['none', 1]);
  assert.deepEqual(fake.state, pristine());
  assert.ok(fake.calls.includes('funnel reset'));
});

test('transaction: what was already public before is left public, only our additions are undone', async () => {
  const fake = fakeTailscale({initial: {443: '127.0.0.1:18445', 8443: '127.0.0.1:8443'}, failFunnel: {2: 'boom'}});
  fake.state.AllowFunnel['nomade.example.invalid:443'] = true;
  const before = JSON.stringify(fake.state);
  const result = await enablePublic(target, options(fake));
  assert.equal(result.exposure, 'none', 'the previous (owner-chosen) exposure is not an exposure created by this run');
  assert.equal(JSON.stringify(fake.state), before);
  assert.ok(!fake.calls.includes('funnel --tcp=443 tcp://127.0.0.1:18445 off'));
});

test('verification: wrong answers from the public address undo the publication', async () => {
  const fake = fakeTailscale();
  const failedCheck = {state: 'failed', checks: [{id: 'console-login', ok: false, kind: 'response', detail: 'expected the NOMADE console'}]};
  const result = await enablePublic(target, options(fake, {check: async () => failedCheck, verifyMs: 1}));
  assert.deepEqual([result.code, result.exposure, exitCodeFor(result)], ['VERIFY_FAILED', 'none', 1]);
  assert.deepEqual(fake.state, pristine());
});

test('verification: published but not reachable yet is "propagating" (exit 4, exposed, never "private")', async () => {
  const lines = [];
  const fake = fakeTailscale();
  const result = await enablePublic(target, options(fake, {check: async () => ({state: 'propagating', checks: []}), verifyMs: 1, log: line => lines.push(line)}));
  assert.deepEqual([result.ok, result.state, result.verified, exitCodeFor(result)], [true, 'propagating', false, 4]);
  assert.match(lines.join('\n'), /does not answer from the Internet yet/);
  assert.doesNotMatch(lines.join('\n'), /\[OK\] Public access verified/);
  assert.deepEqual(await publicStatus(target, {run: fake.run}), {mcp: true, console: true});
});

test('verification: waits through propagation and succeeds as soon as everything answers', async () => {
  let passes = 0;
  const fake = fakeTailscale();
  const check = async () => (++passes < 3 ? {state: 'propagating', checks: []} : publicNow);
  const result = await enablePublic(target, options(fake, {check, verifyMs: 600000}));
  assert.deepEqual([result.state, passes], ['public', 3]);
});

test('--no-verify reports "requested", never "public"', async () => {
  const result = await enablePublic(target, options(fakeTailscale(), {verifyMs: 0}));
  assert.deepEqual([result.state, result.verified, exitCodeFor(result)], ['requested', false, 4]);
});

test('off: closes both public ports, rebuilds the private console and verifies it', async () => {
  const fake = fakeTailscale();
  await enablePublic(target, options(fake));
  const result = await disablePublic(target, {run: fake.run, probeLocal: fake.probeLocal, log: quiet});
  assert.equal(result.ok, true);
  assert.deepEqual(fake.state, pristine());
  assert.deepEqual(await publicStatus(target, {run: fake.run}), {mcp: false, console: false});
});

test('off: if closing cannot be verified it says so', async () => {
  const lines = [];
  const fake = fakeTailscale();
  await enablePublic(target, options(fake));
  const stuck = fakeTailscale({failOff: true});
  stuck.state.TCP = fake.state.TCP; stuck.state.AllowFunnel = fake.state.AllowFunnel;
  const result = await disablePublic(target, {run: stuck.run, probeLocal: stuck.probeLocal, log: line => lines.push(line)});
  assert.equal(result.ok, false);
  assert.match(lines.join('\n'), /WARNING: closing could not be verified/);
});

test('the command line works end to end with a Tailscale stand-in and maps results to exit codes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pubcli-'));
  const bin = join(dir, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'tailscale'), `#!/bin/sh\necho "$@" >> "${dir}/calls.log"\nif [ "$1 $2 $3" = "serve status --json" ]; then echo '{"TCP":{"8443":{"TCPForward":"127.0.0.1:8443"}}}'; fi\n`);
  await chmod(join(bin, 'tailscale'), 0o755);
  const config = join(dir, 'config.json');
  await writeFile(config, JSON.stringify({origin: 'https://nomade.example.invalid', adminUi: {privatePort: 8443}}));
  const script = new URL('../scripts/nomade-public.mjs', import.meta.url).pathname;
  const env = {...process.env, PATH: `${bin}:${process.env.PATH}`, LANG: 'en_US.UTF-8'};
  const on = spawnSync('node', [script, 'on', '--config', config, '--yes', '--no-verify'], {encoding: 'utf8', env});
  assert.equal(on.status, 4, on.stdout + on.stderr);
  assert.match(on.stdout, /requested, not verified/);
  const log = await readFile(join(dir, 'calls.log'), 'utf8');
  assert.match(log, /^serve status --json\nfunnel --bg --tcp 443 tcp:\/\/127\.0\.0\.1:18445\nfunnel --bg --tcp 8443 tcp:\/\/127\.0\.0\.1:8443\n/);
  assert.equal(spawnSync('node', [script, 'sideways', '--config', config], {encoding: 'utf8'}).status, 1);
});

test('rollback never globally resets unrelated private Serve mappings', async () => {
  const fake = fakeTailscale({initial: {8443:'127.0.0.1:8443',9999:'127.0.0.1:9999'},failFunnel:{2:'boom'},stickyFlag:true});
  const result = await enablePublic(target, options(fake));
  assert.equal(result.exposure,'possible');
  assert.equal(exitCodeFor(result),3);
  assert.deepEqual(fake.state.TCP[9999],{TCPForward:'127.0.0.1:9999'});
  assert.ok(!fake.calls.includes('funnel reset'));
});
