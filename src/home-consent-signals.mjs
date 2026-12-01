// What the owner is TOLD at consent time must match what actually runs (AUD-14/15/16).
// Pure decision functions, read by the consent page on every render.
import {readFileSync} from 'node:fs';
import {isAbsolute, join} from 'node:path';

const LEGACY_AUTO_PUBLISH_KEYS = ['automaticPublish', 'timerVerified', 'scheduler'];
const RUNNER_OK = new Set(['active', 'prepared', 'no_change', 'ordered', 'held']);

// Single key: config.autoPublish = {enabled: true, heartbeatFile: <absolute>, maxAgeSeconds?}.
// The heartbeat is written by the owner runner after every completed cycle.
export function parseAutoPublish(config) {
  for (const k of LEGACY_AUTO_PUBLISH_KEYS) if (Object.hasOwn(config, k)) throw Error(`Unsupported key ${k}: use autoPublish {enabled, heartbeatFile}`);
  const a = config.autoPublish;
  if (a === undefined) return null;
  if (!a || typeof a !== 'object' || Array.isArray(a) || Object.keys(a).some(k => !['enabled', 'heartbeatFile', 'maxAgeSeconds'].includes(k))
    || a.enabled !== true || typeof a.heartbeatFile !== 'string' || !isAbsolute(a.heartbeatFile)
    || (a.maxAgeSeconds !== undefined && (!Number.isSafeInteger(a.maxAgeSeconds) || a.maxAgeSeconds < 60 || a.maxAgeSeconds > 86400))) {
    throw Error('Invalid autoPublish configuration: {enabled: true, heartbeatFile: absolute path, maxAgeSeconds?: 60..86400}');
  }
  return Object.freeze({heartbeatFile: a.heartbeatFile, maxAgeSeconds: a.maxAgeSeconds ?? 3600});
}

// Automatic publication is announced only when it is configured, the refresh is
// enabled AND the runner proved a recent completed cycle. Anything else: manual.
export function autoPublishActive({autoPublish, refreshEnabled, read = path => readFileSync(path, 'utf8'), now = Date.now}) {
  if (!autoPublish || !refreshEnabled) return false;
  try {
    const beat = JSON.parse(read(autoPublish.heartbeatFile));
    const at = Date.parse(beat?.at);
    if (!RUNNER_OK.has(beat?.status) || !Number.isFinite(at)) return false;
    const age = (now() - at) / 1000;
    return age >= -60 && age <= autoPublish.maxAgeSeconds;
  } catch { return false; }
}

// Durable consent is announced only once the served generation has been assessed durable.
export const durableBannerActive = ({durable, assessment}) => Boolean(durable && assessment && assessment.durable === true);

// The test label comes from the instance identity or the pinned projection, never from free configuration.
const TEST_DOMAINS = ['.invalid', '.test', '.example', '.localhost'];
export function assertNoFixtureFlags(config) {
  for (const k of ['fixture', 'fictional', 'realVault']) if (Object.hasOwn(config, k)) throw Error(`Unsupported key ${k}: the test label comes from the pinned projection`);
}
export function fixtureLabel({origin, root, exists}) {
  const host = new URL(origin).hostname;
  if (TEST_DOMAINS.some(d => host.endsWith(d))) return true;
  return Boolean(root) && exists(join(root, '.nomade-fixture'));
}
