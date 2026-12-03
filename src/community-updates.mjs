import { readFile, stat } from 'node:fs/promises';
import { createConnection } from 'node:net';

const repository = 'nomade-project/NOMADE-Community';
const releaseUrl = `https://api.github.com/repos/${repository}/releases/latest`;
const socketPath = '/run/nomade-update.sock';
const statePath = '/var/lib/nomade-updates/status.json';
const versionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-rc\.(0|[1-9]\d{0,8}))?$/;
const stableTag = /^v(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;

function versionParts(version) {
  const match = typeof version === 'string' && versionPattern.exec(version);
  return match && [...match.slice(1, 4).map(Number), match[4] === undefined ? Infinity : Number(match[4])];
}

export function isNewerRelease(tag, installed) {
  if (typeof tag !== 'string' || !stableTag.test(tag)) return false;
  const previous = versionParts(installed);
  if (!previous) return false;
  const candidate = versionParts(tag.slice(1));
  const difference = candidate.findIndex((part, index) => part !== previous[index]);
  return difference !== -1 && candidate[difference] > previous[difference];
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

export async function installedCommunityRelease() {
  const installed = await readJson(new URL('../package.json', import.meta.url)).catch(() => null);
  const release = await readJson(new URL('../release-info.json', import.meta.url)).catch(() => null);
  if (release && stableTag.test(release.tag) && /^[a-f0-9]{40}$/.test(release.commit)) {
    return { version: release.tag.slice(1), commit: release.commit };
  }
  if (versionParts(installed?.version)) return { version: installed.version, commit: null };
  const manifest = await readJson(new URL('../EXPORT-MANIFEST.json', import.meta.url)).catch(() => null);
  return { version: typeof manifest?.tag === 'string' ? manifest.tag.replace(/^v/, '') : null, commit: null };
}

async function githubLatest() {
  const response = await fetch(releaseUrl, {
    headers: { Accept: 'application/vnd.github+json' },
    redirect: 'error',
    signal: AbortSignal.timeout(7000)
  });
  if (!response.ok) throw Error('GitHub release lookup failed');
  const release = await response.json();
  if (release.draft !== false || release.prerelease !== false || !stableTag.test(release.tag_name)) {
    throw Error('Invalid Community release');
  }
  return {
    tag: release.tag_name,
    url: `https://github.com/${repository}/releases/tag/${release.tag_name}`,
    publishedAt: release.published_at,
    notes: typeof release.body === 'string' ? release.body.slice(0, 16000) : ''
  };
}

function requestInstall(tag) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let reply = '';
    socket.setTimeout(3000, () => socket.destroy(Error('Update service timed out')));
    socket.on('error', reject);
    socket.on('connect', () => socket.write(tag + '\n'));
    socket.on('data', data => {
      reply += data.toString('utf8');
      if (reply.length > 40) socket.destroy(Error('Invalid update service reply'));
      if (!reply.includes('\n')) return;
      socket.destroy();
      if (reply === 'accepted\n') resolve();
      else reject(Object.assign(Error('Another update is running or the request was rejected'), { status: 409 }));
    });
    socket.on('close', () => reject(Error('Update service closed the connection')));
  });
}

export function makeCommunityUpdates({ latest = githubLatest, current = installedCommunityRelease,
  readState = () => readJson(statePath), ready = async () => (await stat(socketPath)).isSocket(),
  request = requestInstall, clock = Date.now } = {}) {
  let cached;
  let inflight;
  async function getLatest(force = false) {
    if (cached && cached.expires - (force ? 290000 : 0) > clock()) return cached.release;
    inflight ??= latest().then(release => {
      cached = { release, expires: clock() + 300000 };
      return release;
    }).finally(() => { inflight = undefined; });
    return inflight;
  }

  return {
    async status(force = false) {
      const [installed, result, canInstall, release] = await Promise.all([
        current(), readState().catch(() => null), ready().catch(() => false), getLatest(force).catch(() => null)
      ]);
      const interrupted = result?.state === 'running' &&
        (!Number.isFinite(Date.parse(result.at)) || clock() - Date.parse(result.at) > 60 * 60 * 1000);
      return { installed, update: isNewerRelease(release?.tag, installed.version) ? release : null,
        checked: Boolean(release), canInstall, result: interrupted ? { ...result, state: 'failed' } : result };
    },
    async install(body) {
      if (typeof body.tag !== 'string' || !stableTag.test(body.tag)) throw Object.assign(Error('Invalid tag'), { status: 400 });
      const [release, installed] = await Promise.all([getLatest(), current()]);
      if (body.tag !== release.tag || !isNewerRelease(body.tag, installed.version)) {
        throw Object.assign(Error('Release changed'), { status: 409 });
      }
      await request(body.tag);
      return { accepted: true };
    }
  };
}
