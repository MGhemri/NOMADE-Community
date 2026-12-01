// In-memory fixed-window rate limiter (AUD-31). No dependency, no storage, bounded
// memory: at most `maxKeys` keys per window, refused beyond (fail closed).
// Used twice on the public MCP routes: a GLOBAL limit checked before any token
// introspection (cheap refusal under flood) and a PER-ACTOR limit after authentication.
export function makeRateLimiter({max, windowMs, maxKeys = 1000, now = Date.now}) {
  if (!Number.isSafeInteger(max) || max < 1 || !Number.isSafeInteger(windowMs) || windowMs < 100 || !Number.isSafeInteger(maxKeys) || maxKeys < 1) {
    throw Error('Invalid rate limit');
  }
  let window = -1;
  let counts = new Map();
  return Object.freeze({
    // Returns 0 when allowed, otherwise the number of seconds to wait.
    take(key) {
      const t = now();
      const w = Math.floor(t / windowMs);
      if (w !== window) { window = w; counts = new Map(); }
      const n = counts.get(key) ?? 0;
      if (n === 0 && counts.size >= maxKeys) return Math.max(1, Math.ceil(((w + 1) * windowMs - t) / 1000));
      if (n >= max) return Math.max(1, Math.ceil(((w + 1) * windowMs - t) / 1000));
      counts.set(key, n + 1);
      return 0;
    }
  });
}

// Public MCP limits: defaults sized for a single owner and a few agents on a small
// device; configurable within bounds (config.limits).
export const DEFAULT_LIMITS = Object.freeze({globalPerSecond: 20, actorPerMinute: 120});
export function parseLimits(value) {
  if (value === undefined) return DEFAULT_LIMITS;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !Object.hasOwn(DEFAULT_LIMITS, k))) throw Error('Invalid limits configuration');
  const out = {...DEFAULT_LIMITS, ...value};
  if (!Number.isSafeInteger(out.globalPerSecond) || out.globalPerSecond < 1 || out.globalPerSecond > 1000
    || !Number.isSafeInteger(out.actorPerMinute) || out.actorPerMinute < 1 || out.actorPerMinute > 10000) throw Error('Invalid limits configuration');
  return Object.freeze(out);
}
