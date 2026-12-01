// AUD-14/15/16: what the consent page announces matches what actually runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {assertNoFixtureFlags, autoPublishActive, durableBannerActive, fixtureLabel, parseAutoPublish} from '../src/home-consent-signals.mjs';
import {writeRunnerHeartbeat} from '../src/doc-owner-runner.mjs';

test('one single autoPublish key; legacy synonyms and loose values are refused at startup', () => {
  assert.equal(parseAutoPublish({}), null);
  assert.deepEqual({...parseAutoPublish({autoPublish: {enabled: true, heartbeatFile: '/run/nomade/heartbeat.json'}})}, {heartbeatFile: '/run/nomade/heartbeat.json', maxAgeSeconds: 3600});
  for (const k of ['automaticPublish', 'timerVerified', 'scheduler']) assert.throws(() => parseAutoPublish({[k]: true}), /Unsupported key/);
  for (const bad of [true, {enabled: true}, {timerVerified: true}, {enabled: true, heartbeatFile: 'rel.json'}, {enabled: false, heartbeatFile: '/a'}, {enabled: true, heartbeatFile: '/a', maxAgeSeconds: 5}, {enabled: true, heartbeatFile: '/a', extra: 1}]) {
    assert.throws(() => parseAutoPublish({autoPublish: bad}), /autoPublish/, JSON.stringify(bad));
  }
});

test('automatic publication is announced only with refresh enabled and a fresh runner heartbeat', () => {
  const autoPublish = parseAutoPublish({autoPublish: {enabled: true, heartbeatFile: '/hb', maxAgeSeconds: 600}});
  const t = Date.parse('2026-12-01T10:00:00Z');
  const beat = (at, status = 'no_change') => () => JSON.stringify({at, status});
  const active = (read, extra = {}) => autoPublishActive({autoPublish, refreshEnabled: true, read, now: () => t, ...extra});
  assert.equal(active(beat('2026-12-01T09:55:00Z')), true);
  assert.equal(active(beat('2026-12-01T09:40:00Z')), false, 'stale heartbeat: the timer is not healthy');
  assert.equal(active(beat('2026-12-01T09:55:00Z', 'refused')), false, 'a refused cycle is no proof');
  assert.equal(active(() => { throw Error('ENOENT'); }), false, 'missing heartbeat: manual');
  assert.equal(active(() => 'not json'), false);
  assert.equal(active(beat('2026-12-01T09:55:00Z'), {refreshEnabled: false}), false, 'no refresh: nothing is published automatically');
  assert.equal(autoPublishActive({autoPublish: null, refreshEnabled: true, read: beat('2026-12-01T09:55:00Z'), now: () => t}), false);
});

test('durable consent is announced only after the served generation was assessed durable', () => {
  assert.equal(durableBannerActive({durable: {enabled: true}, assessment: null}), false, 'not yet assessed: strict text');
  assert.equal(durableBannerActive({durable: {enabled: true}, assessment: {durable: false}}), false);
  assert.equal(durableBannerActive({durable: {enabled: true}, assessment: {durable: true}}), true);
  assert.equal(durableBannerActive({durable: null, assessment: {durable: true}}), false);
});

test('the test label comes from the instance identity or the pinned projection, never from configuration', () => {
  for (const k of ['fixture', 'fictional', 'realVault']) assert.throws(() => assertNoFixtureFlags({[k]: false}), /Unsupported key/);
  assert.doesNotThrow(() => assertNoFixtureFlags({origin: 'https://nomade.example.org'}));
  const none = () => false;
  assert.equal(fixtureLabel({origin: 'https://nomade.example.org', root: '/srv/gen', exists: none}), false);
  assert.equal(fixtureLabel({origin: 'https://recette.invalid', root: '/srv/gen', exists: none}), true);
  assert.equal(fixtureLabel({origin: 'https://nomade.example.org', root: '/srv/gen', exists: p => p === '/srv/gen/.nomade-fixture'}), true);
  assert.equal(fixtureLabel({origin: 'https://nomade.example.org', root: null, exists: () => true}), false);
});

test('the runner heartbeat is written atomically and read back as a fresh proof', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nomade-heartbeat-'));
  try {
    const file = join(dir, 'heartbeat.json');
    await writeRunnerHeartbeat({file, status: 'active', now: () => new Date('2026-12-01T10:00:00Z')});
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {at: '2026-12-01T10:00:00.000Z', status: 'active'});
    const autoPublish = parseAutoPublish({autoPublish: {enabled: true, heartbeatFile: file}});
    assert.equal(autoPublishActive({autoPublish, refreshEnabled: true, now: () => Date.parse('2026-12-01T10:05:00Z')}), true);
  } finally { await rm(dir, {recursive: true, force: true}); }
});
