// AUD-30: an encrypted backup of a NOMADE installation restores in isolation, with the
// same vault history and the same database content; any alteration or wrong key is refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import {chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import mariadb from 'mariadb';
import {createBackup, decryptArchive, encryptArchive, readBackupKey, restoreBackup} from '../src/backup.mjs';
import {initVault} from '../scripts/nomade-init-vault.mjs';
import {migrate} from '../scripts/nomade-migrate.mjs';
import {publishInitial} from '../scripts/nomade-publish-initial.mjs';

test('archive encryption is authenticated: wrong key or any altered byte is refused', () => {
  const key = randomBytes(32), plain = Buffer.from('fictional archive');
  const box = encryptArchive(plain, key);
  assert.deepEqual(decryptArchive(box, key), plain);
  assert.throws(() => decryptArchive(box, randomBytes(32)), /authentication failed/);
  for (const i of [9, 25, box.length - 1]) { const bad = Buffer.from(box); bad[i] ^= 1; assert.throws(() => decryptArchive(bad, key), /authentication failed|Not a NOMADE/); }
  assert.throws(() => decryptArchive(Buffer.from('nope'), key), /Not a NOMADE/);
});

test('the backup key file must be 32 private bytes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nomade-key-'));
  try {
    const f = join(dir, 'k'); await writeFile(f, randomBytes(32), {mode: 0o600});
    assert.equal((await readBackupKey(f)).length, 32);
    await chmod(f, 0o644); await assert.rejects(readBackupKey(f), /private/);
    await writeFile(join(dir, 's'), randomBytes(16), {mode: 0o600}); await assert.rejects(readBackupKey(join(dir, 's')), /32 bytes/);
  } finally { await rm(dir, {recursive: true, force: true}); }
});

const url = process.env.MARIADB_TEST_URL;
test('backup then isolated restore: same vault head, same database rows, retention, off-machine copy', {skip: !url}, async () => {
  const base = await mkdtemp(join(tmpdir(), 'nomade-backup-test-'));
  const u = new URL(url);
  const admin = await mariadb.createConnection({host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password)});
  const src = 'nomade_backup_src', dst = 'nomade_backup_dst';
  const at = (db) => { const x = new URL(url); x.pathname = '/' + db; return x.href; };
  try {
    for (const d of [src, dst]) { await admin.query(`DROP DATABASE IF EXISTS \`${d}\``); await admin.query(`CREATE DATABASE \`${d}\``); }
    await migrate(at(src));
    const conf = join(base, 'conf'); await mkdir(conf, {mode: 0o700}); await chmod(conf, 0o700);
    const vault = join(base, 'vault');
    await initVault({vault, configDir: conf});
    const key = randomBytes(32);
    const out = join(base, 'out'), copy = join(base, 'offsite');
    const times = ['2026-12-01T10:00:00Z', '2026-12-02T10:00:00Z', '2026-12-03T10:00:00Z'];
    const runtime = Object.fromEntries(['runner', 'applicator', 'refresh', 'generations'].map(name => [name, join(base, name)]));
    for (const dir of Object.values(runtime)) await mkdir(dir, {mode: 0o700});
    runtime.profile = join(conf, 'documentary.json');
    const profile = await publishInitial({vault, outDir: runtime.generations, profileFile: runtime.profile});
    const runnerJournal = 'fixture cycle journal\n';
    await writeFile(join(runtime.runner, 'journal.jsonl'), runnerJournal);
    await writeFile(join(runtime.applicator, 'journal.jsonl'), 'fixture applicator journal\n');
    await writeFile(join(runtime.refresh, 'refresh-state.json'), JSON.stringify({current: {commit: profile.commit, activation: profile.activation}, pending: null}));
    const backup = {dbUrl: at(src), vault, configFiles: [join(conf, 'policy.json'), join(conf, 'vault-authorization.json')], key, outDir: out, copyTo: copy, retain: 2};
    let last;
    for (const time of times.slice(0, 2)) await createBackup({...backup, now: () => new Date(time)});
    last = await createBackup({...backup, runtime, now: () => new Date(times[2])});
    assert.deepEqual((await readdir(out)).sort(), ['nomade-backup-20261202T100000Z.nbk', 'nomade-backup-20261203T100000Z.nbk'], 'retention keeps the 2 latest');
    assert.deepEqual((await readdir(copy)).sort(), (await readdir(out)).sort(), 'off-machine copy follows');
    assert.equal(last.copyVerified, true);
    assert.equal(last.manifest.format, 2);
    assert.doesNotMatch((await readFile(last.file)).toString('latin1'), /CREATE TABLE|AGENTS\.md/, 'nothing readable in clear');

    const into = join(base, 'restored');
    const r = await restoreBackup({file: join(copy, 'nomade-backup-20261203T100000Z.nbk'), key, intoDir: into, dbUrl: at(dst)});
    assert.equal(r.manifest.vault_head, last.manifest.vault_head);
    assert.equal(r.manifest.runtime.commit, profile.commit);
    assert.equal(await readFile(join(into, 'runtime', 'runner', 'journal.jsonl'), 'utf8'), runnerJournal);
    assert.equal(await readFile(join(into, 'runtime', 'applicator', 'journal.jsonl'), 'utf8'), 'fixture applicator journal\n');
    assert.deepEqual((await readdir(r.vault)).sort(), ['.git', '00_NOMADE', '01_Inbox', 'AGENTS.md']);
    const tables = async d => (await admin.query(`SELECT table_name AS t, table_rows AS n FROM information_schema.tables WHERE table_schema=? ORDER BY 1`, [d])).map(x => x.t);
    assert.deepEqual(await tables(dst), await tables(src));
    for (const t of ['aimh_owner_factor', 'aimh_vault_proposal_guard', 'aimh_owner_passkey_guard'])
      assert.deepEqual(await admin.query(`SELECT * FROM \`${dst}\`.${t}`), await admin.query(`SELECT * FROM \`${src}\`.${t}`), t);
    await assert.rejects(restoreBackup({file: last.file, key, intoDir: into}), /new or empty directory/, 'never overwrites');
    await assert.rejects(restoreBackup({file: last.file, key, intoDir: join(base, 'again'), dbUrl: at(dst)}), /new and empty/, 'never loads into a used database');
    await assert.rejects(restoreBackup({file: last.file, key: randomBytes(32), intoDir: join(base, 'wrongkey')}), /authentication failed/);
    await writeFile(join(vault, 'local-draft.md'), 'work in progress\n');
    await assert.rejects(createBackup({...backup, runtime}), /local vault changes/);
    assert.equal(await readFile(join(vault, 'local-draft.md'), 'utf8'), 'work in progress\n');
  } finally {
    for (const d of [src, dst]) await admin.query(`DROP DATABASE IF EXISTS \`${d}\``).catch(() => {});
    await admin.end(); await rm(base, {recursive: true, force: true});
  }
});
