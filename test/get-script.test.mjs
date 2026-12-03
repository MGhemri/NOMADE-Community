import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const original = readFileSync(join(root, 'get.sh'), 'utf8');
const git = (cwd, ...args) => execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'get-'));
  const repo = join(dir, 'repo');
  execFileSync('git', ['init', '-q', repo]);
  git(repo, 'config', 'user.email', 'a@example.org');
  git(repo, 'config', 'user.name', 'a');
  writeFileSync(join(repo, 'install.sh'), '#!/usr/bin/env bash\necho stub\n');
  writeFileSync(join(repo, 'EXPORT-MANIFEST.json'), '{}\n');
  writeFileSync(join(repo, 'app-home-connector.mjs'), '\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'stub');
  const sha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'tag', 'v1.0.1');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'curl'), `#!/usr/bin/env bash
case "\${@: -1}" in
  */latest) printf '%s' 'https://github.com/nomade-project/NOMADE-Community/releases/tag/v1.0.1';;
  */v1.0.1/nomade-release.json) printf '%s' '{"tag":"v1.0.1","commit":"${sha}"}';;
  *) exit 22;;
esac
`, {mode:0o755});
  const dest = join(dir, 'dest');
  const script = join(dir, 'get.sh');
  writeFileSync(script, original
    .replace(/^REPO=.*$/m, `REPO='file://${repo}'`)
    .replace(/^DEST=.*$/m, `DEST='${dest}'`)
    .replace(/^export PATH=.*$/m, `export PATH='${bin}':"$PATH"`));
  return {dir, repo, sha, dest, script};
}
const run = (script, ...args) => spawnSync('bash', [script, ...args], {encoding: 'utf8'});

test('get.sh passes the shell syntax check and uses the official release channel', () => {
  execFileSync('bash', ['-n', join(root, 'get.sh')]);
  assert.match(original, /^RELEASES='https:\/\/github\.com\/nomade-project\/NOMADE-Community\/releases'$/m);
  assert.match(original, /^REPO='https:\/\/github\.com\/nomade-project\/NOMADE-Community\.git'$/m);
});

test('--check downloads the pinned commit, marks it and installs nothing', () => {
  const f = fixture();
  const result = run(f.script, '--check');
  assert.ok(result.stdout.includes(`commit ${f.sha}`), result.stdout + result.stderr);
  assert.ok(existsSync(join(f.dest, '.nomade-get')) && existsSync(join(f.dest, 'install.sh')));
  assert.equal(git(f.dest, 'rev-parse', 'HEAD'), f.sha);
  assert.deepEqual(JSON.parse(readFileSync(join(f.dest, 'release-info.json'))), {tag:'v1.0.1',commit:f.sha});
});

test('unsafe or malformed arguments are refused before any download', () => {
  const f = fixture();
  for (const bad of ['main', 'v1; rm -rf /', '--yes', 'ABCDEF']) {
    const result = run(f.script, '--check', bad);
    assert.equal(result.status, 1, bad);
    assert.ok(!existsSync(f.dest), bad);
  }
});

test('a hash that is not in the repository is refused', () => {
  const f = fixture();
  const result = run(f.script, '--check', '0'.repeat(40));
  assert.equal(result.status, 1);
  assert.ok(!existsSync(f.dest));
});

test('an existing folder not created by the script is never touched', () => {
  const f = fixture();
  execFileSync('mkdir', [f.dest]);
  writeFileSync(join(f.dest, 'keep.txt'), 'mine');
  const result = run(f.script, '--check');
  assert.equal(result.status, 1);
  assert.equal(readFileSync(join(f.dest, 'keep.txt'), 'utf8'), 'mine');
});

test('a checkout missing the NOMADE product files is refused', () => {
  const f = fixture();
  git(f.repo, 'rm', '-q', 'app-home-connector.mjs');
  git(f.repo, 'commit', '-qm', 'drop');
  const result = run(f.script, '--check', git(f.repo, 'rev-parse', 'HEAD'));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not a NOMADE community checkout/);
});

test('--private is passed to the installer and nothing else is let through',() => {
  const f = fixture();
  const result = run(f.script, '--check', '--private');
  assert.match(result.stdout, /Would run: cd .* && bash install\.sh --private/, result.stdout + result.stderr);
  assert.equal(run(f.script, '--check', '--public=1').status, 1);
});
