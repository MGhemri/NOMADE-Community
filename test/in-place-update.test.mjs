import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

for (const scenario of ['check', 'update', 'rollback', 'adopt', 'missing-runtime']) {
  test(`in-place update: ${scenario}`, () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'nomade-update-'));
    try {
      const root = join(sandbox, 'product');
      const baseline = join(sandbox, 'baseline');
      const candidate = join(sandbox, 'release');
      const bin = join(sandbox, 'bin');
      for (const path of [root, baseline, candidate, bin]) mkdirSync(path);
      for (const directory of [baseline, candidate]) {
        for (const child of ['src', 'packages', 'ui', 'scripts', 'db', 'deploy/systemd', 'docs/guide'])
          mkdirSync(join(directory, child), {recursive: true});
        const version = directory === candidate ? '1.0.0-rc.4' : '1.0.0-rc.3';
        writeFileSync(join(directory, 'package.json'), JSON.stringify({name: 'nomade-test', version}));
        for (const file of ['app-home-connector.mjs', 'package-lock.json', 'EXPORT-MANIFEST.json', 'get.sh'])
          writeFileSync(join(directory, file), '');
      }
      cpSync(baseline, join(root, 'current'), {recursive: true});
      const commit='b'.repeat(40);
      writeFileSync(join(candidate,'release-info.json'),JSON.stringify({tag:'v1.0.1',commit}));
      if (['adopt','missing-runtime'].includes(scenario)){
        writeFileSync(join(root,'current','src','legacy.mjs'), 'const live = true;\n');
        if (scenario==='adopt')writeFileSync(join(candidate,'src','legacy.mjs'),'const incorporated = true;\n');
      }
      const config = join(sandbox, 'config.json');
      const configText = '{"origin":"https://nomade.example"}';
      writeFileSync(config, configText);
      const mock = (name, body) => writeFileSync(join(bin, name), '#!/usr/bin/env bash\n'+body+'\n', {mode: 0o755});
      mock('git', `if [[ $1 == -C ]]; then echo '${commit}'; else cp -a "$BASELINE/." "\${@: -1}"; fi`);
      mock('systemctl', `case "$*" in
        'show -p WorkingDirectory --value nomade-home.service') echo "$PRODUCT/current";;
        'show -p ActiveState --value '*) echo inactive;;
        'show -p LoadState --value nomade-update.socket') echo loaded;;
        'is-active --quiet '*'.timer') exit 1;;
        'start nomade-home.service'|'stop nomade-home.service') echo "$*" >> "$PRODUCT/events";;
      esac`);
      mock('curl', `if [[ $* == *:18445/admin ]]; then echo 404
        elif [[ $SCENARIO == rollback ]] && grep -q rc.4 "$PRODUCT/current/package.json"; then exit 22
        fi`);
      for (const name of ['npm', 'chown', 'sleep']) mock(name, 'exit 0');
      mock('mariadb-dump', 'echo simulated-database-backup');
      mock('tar', 'if [[ $1 == -C ]]; then printf "simulated-state-backup" > "$4"; else exec /usr/bin/tar "$@"; fi');
      const script = readFileSync(join(import.meta.dirname, '..', 'update.sh'), 'utf8')
        .replace('export PATH=/usr/sbin:/usr/bin:/sbin:/bin', 'export PATH="$MOCK_BIN:$PATH"')
        .replace("[[ $EUID == 0 ]] || die 'Run as root.'", '')
        .replace('root=/opt/nomade', 'root="$PRODUCT"')
        .replace('config=/etc/nomade/config.json', 'config="$TEST_CONFIG"')
        .replace('9>/run/lock/nomade-update.lock', '9>"$PRODUCT/lock"')
        .replaceAll('/usr/bin/node', '"$TEST_NODE"');
      const updater = join(candidate, 'update.sh');
      writeFileSync(updater, script);
      const run = (...args) => spawnSync('bash', [updater, ...args], {
        encoding: 'utf8',
        env: {...process.env, BASELINE: baseline, MOCK_BIN: bin, PRODUCT: root, SCENARIO: scenario, TEST_CONFIG: config, TEST_NODE: process.execPath}
      });
      const adoption=['adopt','missing-runtime'].includes(scenario);
      const fingerprint=adoption?run('--check').stdout.match(/Legacy installation fingerprint: ([a-f0-9]{64})/)?.[1]:null;
      if(adoption)assert.ok(fingerprint);
      const result=adoption?run('--adopt-current='+fingerprint):run(...(scenario==='check'?['--check']:[]));
      assert.equal(result.status, ['rollback','missing-runtime'].includes(scenario) ? 1 : 0, result.stderr || String(result.error));
      const installed = JSON.parse(readFileSync(join(root, 'current', 'package.json'), 'utf8'));
      const installedRelease=join(root,'current','release-info.json');
      const upgraded=['update','adopt'].includes(scenario);
      assert.equal(installed.version, upgraded ? '1.0.0-rc.4' : '1.0.0-rc.3');
      assert.equal(existsSync(installedRelease),upgraded);
      assert.equal(readFileSync(config, 'utf8'), configText);
      if(upgraded){
        assert.deepEqual(JSON.parse(readFileSync(installedRelease)),{tag:'v1.0.1',commit});
        const stage=join(root,readdirSync(root).find(p=>p.startsWith('.update.')));
        assert.equal(readFileSync(join(stage,'backup','nomade.sql'),'utf8'),'simulated-database-backup\n');
      }
      if(scenario==='missing-runtime')assert.match(result.stderr,/Local runtime file absent/);
      if (scenario === 'check') assert.match(result.stdout, /Preflight OK/);
      if (scenario === 'rollback') {
        assert.match(result.stderr, /Restoring the previous code/);
        assert.equal(readFileSync(join(root, 'events'), 'utf8').split('start nomade-home.service').length, 3);
      }
    } finally {
      rmSync(sandbox, {recursive: true, force: true});
    }
  });
}
