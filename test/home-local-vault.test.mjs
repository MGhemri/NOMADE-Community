import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {chmod, mkdir, mkdtemp, readFile, realpath, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {openHomeLocalVault} from '../src/home-local-vault.mjs';
import {vaultSpecs} from '../src/approved-vault-memory.mjs';
import {makeServer} from '../src/server.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');
const actor = {id:'trusted-fixture', scopes:['read']};

test('stages pinned Git bytes; MCP views redact narrowly, paginate and refuse access', async () => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'nomade-home-vault-test-')));
  const repo = join(parent, 'repository');
  const original = join(parent, 'protected');
  const target = join(parent, 'snapshot');
  const project = '02_Projets/Projet_échantillon.md';
  const withheld = '02_Projets/infra.md';
  const journal = 'journal.md';
  const secret = 'fixture-private-value';
  const large = '# Historiqué\r\n'.repeat(1600) + `Password: ${secret}\r\nReference 192.0.2.1.\r\nFin repérable.\r\n`;
  const files = new Map([[project, large], [withheld, 'Private infrastructure sample\n'], [journal, 'Relais daté\n']]);
  await mkdir(join(repo, '02_Projets'), {recursive:true});
  await mkdir(original);
  await writeFile(join(original, 'sentinel.md'), 'original\n');
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'core.autocrlf=false', '-c', 'user.name=NOMADE Test',
    '-c', 'user.email=noreply@localhost.invalid', ...args], {encoding:'utf8', stdio:['ignore','pipe','pipe']}).trim();
  git('init', '-q');
  for (const [path, data] of files) await writeFile(join(repo, path), data);
  git('add', '--', ...files.keys());
  git('-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Snapshot');
  const commit = git('rev-parse', 'HEAD');
  const manifest = {commit, notes:[...files].map(([path, text]) => ({path, bytes:Buffer.byteLength(text), sha256:sha(text)}))};
  const map = {schema_version:1, approved_commit:commit, projects:[
    {id:'example', name:'Projet', notes:[project, withheld]}, {id:'reference', name:'Relais', notes:[]}
  ]};
  const json = async (name, object) => {
    const path = join(parent, name);
    await writeFile(path, JSON.stringify(object));
    return path;
  };
  const manifestFile = await json('approved-manifest.json', manifest);
  const opts = ['--repo', repo, '--manifest', manifestFile, '--manifest-sha256', sha(await readFile(manifestFile)),
    '--project-map', await json('map.json', map), '--withheld-list', await json('exclude.json', [withheld]),
    '--protected-vault', original];
  const stageScript = fileURLToPath(new URL('../scripts/stage-home-private-vault.mjs', import.meta.url));
  const stage = destination => execFileSync(process.execPath, [stageScript, ...opts, '--destination', destination],
    {encoding:'utf8', stdio:['ignore','pipe','pipe']});
  assert.throws(() => stage(original));
  assert.deepEqual(JSON.parse(stage(target)), {commit, stored:3, readable:2, projects:2});
  assert.throws(() => stage(target));
  // NRP-lite moves (PR-06c-2): the previous generation is accepted only through its pinned
  // documentary profile; a profile whose pins do not match the generation is refused.
  {
    const state = join(parent, 'owner-state'); await mkdir(state, {mode:0o700}); await chmod(state, 0o700);
    await writeFile(join(state, 'owner-records.json'), JSON.stringify({schema:1, arbitrations:[], moves:[{from:'Ancien.md', to:project, sha256:'0'.repeat(64), at:'2026-11-14T09:00:00Z'}]}), {mode:0o600});
    const pins = {root:target, commit};
    for (const [k, f] of [['manifestSha256', 'manifest.json'], ['projectMapSha256', 'project-map.json'], ['policySha256', 'mcp-policy.json']]) pins[k] = sha(await readFile(join(target, f)));
    const withPrevious = (destination, profile) => execFileSync(process.execPath, [stageScript, ...opts, '--destination', destination,
      '--previous-profile', profile, '--owner-state', state], {encoding:'utf8', stdio:['ignore','pipe','pipe']});
    const bad = join(parent, 'bad-profile.json'), good = join(parent, 'good-profile.json');
    await writeFile(bad, JSON.stringify({...pins, policySha256:'0'.repeat(64)}));
    await writeFile(good, JSON.stringify(pins));
    assert.throws(() => withPrevious(join(parent, 'next-bad'), bad), undefined, 'an unpinned previous generation is refused');
    withPrevious(join(parent, 'next-good'), good);
    const nrp = JSON.parse(await readFile(join(parent, 'next-good', 'mcp-policy.json'), 'utf8')).nrp;
    assert.deepEqual(nrp.owner_records.moves, [], 'Ancien.md was never served by the approved previous generation');
  }
  assert.equal(await readFile(join(original, 'sentinel.md'), 'utf8'), 'original\n');
  assert.equal(await readFile(join(target, 'manifest.json'), 'utf8'), await readFile(manifestFile, 'utf8'));
  for (const [path, text] of files) assert.equal(await readFile(join(target, 'notes', path), 'utf8'), text);

  const vault = await openHomeLocalVault(target, [actor.id]);
  const read = (path, offset=0) => vault.call(actor, 'vault_read_note', {path, offset});
  const search = query => vault.call(actor, 'vault_search', {query});
  const orientation = await vault.call(actor, 'vault_bootstrap_memory', {mode:'project_map'});
  assert.deepEqual(orientation.projects[0].notes, [project]);
  assert.equal(Object.hasOwn(orientation, 'content'), false);
  await assert.rejects(vault.call({...actor, id:'unknown'}, 'vault_bootstrap_memory', {mode:'project_map'}), {status:403});
  await assert.rejects(vault.call({...actor, scopes:[]}, 'vault_read_note', {path:project}), {status:403});
  await assert.rejects(read(withheld), {status:404});
  await assert.rejects(read('../protected/sentinel.md'), {status:404});
  assert.equal((await read(journal)).note.content, files.get(journal));
  const pages = [];
  let offset = 0;
  do {
    const {note} = await read(project, offset);
    pages.push(note.content);
    assert.equal(sha(note.content), note.page_sha256);
    assert.equal(note.source_sha256, sha(large));
    assert.equal(note.projected, true);
    offset = note.next_offset;
  } while (offset !== null);
  assert.ok(pages.length > 1);
  assert.equal(pages.join(''), large.replace(secret, '[REDACTED_SECRET]'));
  assert.deepEqual((await search('fin repérable')).matches, [{path:project}]);
  assert.deepEqual((await search(secret)).matches, []);
  assert.deepEqual((await search('private infrastructure')).matches, []);
  const hosts = new Set();
  const server = makeServer({hosts, vaultOnly:true, memory:vault, toolSpecs:vaultSpecs,
    authenticateRequest:req => req.headers.authorization === 'Bearer fixture' ? actor : null});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = `127.0.0.1:${server.address().port}`;
  hosts.add(address);
  try {
    const call = async (name, args, authorized) => {
      const headers = {'Content-Type':'application/json', Accept:'application/json, text/event-stream'};
      if (authorized) headers.Authorization = 'Bearer fixture';
      return fetch(`http://${address}/vault/mcp`, {method:'POST', headers,
        body:JSON.stringify({jsonrpc:'2.0', id:1, method:'tools/call', params:{name, arguments:args}})});
    };
    const anonymous = await call('vault_bootstrap_memory', {mode:'project_map'}, false);
    assert.equal(anonymous.status, 401);
    await anonymous.text();
    const allowed = await call('vault_bootstrap_memory', {mode:'project_map'}, true);
    assert.deepEqual((await allowed.json()).result.structuredContent.projects[0].notes, [project]);
    const refused = await call('vault_read_note', {path:withheld}, true);
    const {result} = await refused.json();
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(result.content[0].text).status, 404);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  await writeFile(join(target, 'notes', project), '# Drift\n');
  await assert.rejects(read(project), {status:409});
});
