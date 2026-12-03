import { strict as assert } from 'node:assert';
import test from 'node:test';
import { isNewerRelease, makeCommunityUpdates } from '../src/community-updates.mjs';
import { selectRoute } from '../src/http-routes.mjs';

test('only newer official stable version numbers are offered', () => {
  assert.equal(isNewerRelease('v1.0.0', '1.0.0-rc.9'), true);
  assert.equal(isNewerRelease('v1.0.10', '1.0.9'), true);
  assert.equal(isNewerRelease('v1.0.0', '1.0.0'), false);
  assert.equal(isNewerRelease('v1.0.7', '1.0.9'), false);
  assert.equal(isNewerRelease('v1.1.0-rc.1', '1.0.0'), false);
  assert.equal(isNewerRelease('main', '1.0.0'), false);
});

test('checking an update is read-only and installation is pinned to the offered tag', async () => {
  let time = 0;
  let lookups = 0;
  const requested = [];
  const service = makeCommunityUpdates({
    latest: async () => ({ tag: ++lookups === 1 ? 'v1.0.1' : 'v1.0.2' }),
    current: async () => ({ version: '1.0.0', commit: null }),
    readState: async () => null,
    ready: async () => true,
    request: async tag => requested.push(tag),
    clock: () => time
  });
  assert.equal((await service.status()).update.tag, 'v1.0.1');
  assert.equal((await service.status()).canInstall, true);
  assert.deepEqual(requested, []);
  await assert.rejects(service.install({ tag: 'main' }), { status: 400 });
  await assert.rejects(service.install({ tag: 'v1.0.0' }), { status: 409 });
  time = 10001;
  assert.equal((await service.status(true)).update.tag, 'v1.0.2');
  await assert.rejects(service.install({ tag: 'v1.0.1' }), { status: 409 });
  assert.deepEqual(await service.install({ tag: 'v1.0.2' }), { accepted: true });
  assert.deepEqual(requested, ['v1.0.2']);
});

test('the update endpoints are private owner-console endpoints', () => {
  for (const endpoint of ['updates', 'check-updates', 'install-update']) {
    assert.equal(selectRoute('/admin/api/' + endpoint), 'admin');
  }
});
