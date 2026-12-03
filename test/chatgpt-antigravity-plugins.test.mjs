import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp, mkdir, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {installAntigravity} from '../plugins/antigravity/scripts/install.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = async path => (await readFile(join(root, path), 'utf8')).replace(/\r\n/g, '\n');

const listen = () => new Promise(resolve => {
  const server = createServer((req, res) => {
    if (req.url === '/.well-known/oauth-protected-resource/vault/mcp') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({resource: `http://${req.headers.host}/vault/mcp`}));
    }
    res.statusCode = 401; res.setHeader('www-authenticate','Bearer'); res.end('{}');
  });
  server.listen(0, '127.0.0.1', () => resolve({server, origin: `http://127.0.0.1:${server.address().port}`}));
});

test('checker copies are identical in all three plugins', async () => {
  const [a, b, c] = await Promise.all(['claude', 'chatgpt', 'antigravity'].map(name => read(`plugins/${name}/scripts/check-instance.mjs`)));
  assert.equal(a, b);
  assert.equal(a, c);
});

test('antigravity install writes the MCP entry and the skill, keeping other servers', async () => {
  const {server, origin} = await listen();
  const home = await mkdtemp(join(tmpdir(), 'agy-'));
  try {
    await mkdir(join(home, '.gemini', 'config'), {recursive: true});
    await writeFile(join(home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({mcpServers: {other: {command: 'x'}}}));
    const result = await installAntigravity(origin, {home});
    assert.equal(result.ok, true);
    const config = JSON.parse(await readFile(result.configPath, 'utf8'));
    assert.deepEqual(config.mcpServers.nomade_read, {serverUrl: origin + '/vault/mcp', oauth: {clientId: 'nomade-home-antigravity'}});
    assert.deepEqual(config.mcpServers.other, {command: 'x'});
    assert.ok(JSON.parse(await readFile(result.configPath + '.bak', 'utf8')).mcpServers.other);
    assert.match(await readFile(join(result.skillDir, 'SKILL.md'), 'utf8'), /^---\r?\nname: nomade-memory\r?\n/);
    assert.equal((await installAntigravity(origin, {home})).ok, true, 'idempotent');
  } finally { server.close(); }
});

test('antigravity install refuses invalid config and bad address without writing', async () => {
  const {server, origin} = await listen();
  const home = await mkdtemp(join(tmpdir(), 'agy-'));
  try {
    await mkdir(join(home, '.gemini', 'config'), {recursive: true});
    const path = join(home, '.gemini', 'config', 'mcp_config.json');
    await writeFile(path, '{broken');
    assert.equal((await installAntigravity(origin, {home})).code, 'CONFIG_INVALID');
    assert.equal(await readFile(path, 'utf8'), '{broken');
    assert.equal((await installAntigravity('http://example.com', {home})).code, 'INSTANCE_NOT_HTTPS');
  } finally { server.close(); }
});

test('ChatGPT kit has bilingual instructions and an instance-neutral OAuth template', async () => {
  const text = await read('plugins/chatgpt/INSTRUCTIONS.md');
  assert.ok(text.includes('## Français') && text.includes('## English') && text.includes('project_resume'));
  const template = JSON.parse(await read('ui/assets/chatgpt/connector.template.json'));
  const server = template.mcpServers.nomade;
  assert.equal(server.url, null);
  const auth = server.extensions['com.openai'].auth;
  assert.deepEqual(auth.client, {mode:'provided', clientId:null, tokenEndpointAuthMethod:'none'});
  assert.deepEqual(auth.defaultScopes, []);
  const readme = await read('plugins/chatgpt/README.md');
  assert.ok(readme.includes('--chatgpt-callback') && readme.includes('## English'));
});

test('antigravity template matches the server profile shape', async () => {
  const template = JSON.parse(await read('plugins/antigravity/mcp_config.template.json'));
  assert.deepEqual(Object.keys(template.mcpServers.nomade_read).sort(), ['oauth', 'serverUrl']);
  assert.equal(template.mcpServers.nomade_read.oauth.clientId, 'nomade-home-antigravity');
});

test('new kits carry no secret-looking strings', async () => {
  for (const file of ['chatgpt/README.md', 'chatgpt/INSTRUCTIONS.md', 'antigravity/README.md', 'antigravity/skills/nomade-memory/SKILL.md']) {
    assert.doesNotMatch(await read(`plugins/${file}`), /(secret|token)\s*[:=]\s*\S{12,}/i, file);
  }
});
