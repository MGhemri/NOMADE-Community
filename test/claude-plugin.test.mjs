import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, readdir, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = async path => (await readFile(join(root, path), 'utf8')).replace(/\r\n/g, '\n');
const json = async path => JSON.parse(await read(path));

async function files(dir) {
  const out = [];
  for (const entry of await readdir(dir, {withFileTypes: true})) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await files(full));
    else out.push(full);
  }
  return out;
}

test('plugin manifest is valid', async () => {
  const manifest = await json('plugins/claude/.claude-plugin/plugin.json');
  assert.equal(manifest.name, 'nomade-home');
  assert.equal(manifest.version, '1.0.0-rc.1');
  assert.equal(manifest.license, 'Apache-2.0');
  assert.ok(manifest.description.length > 20);
});

test('marketplace lists the plugin', async () => {
  const market = await json('.claude-plugin/marketplace.json');
  assert.equal(market.name, 'nomade');
  assert.equal(market.plugins.length, 1);
  assert.equal(market.plugins[0].name, 'nomade-home');
  assert.equal(market.plugins[0].source, './plugins/claude');
  assert.ok((await stat(join(root, market.plugins[0].source))).isDirectory());
});

test('plugin contains no secret-looking strings', async () => {
  for (const file of await files(join(root, 'plugins/claude'))) {
    assert.doesNotMatch(await readFile(file, 'utf8'), /(secret|token)\s*[:=]\s*\S{12,}/i, file);
  }
});

test('nomade-memory has front matter', async () => {
  const text = await read('plugins/claude/skills/nomade-memory/SKILL.md');
  assert.match(text, /^---\nname: nomade-memory\n/);
  assert.match(text, /description:.*NOMADE.*memory/i);
});

test('behaviour rules are present', async () => {
  const text = await read('plugins/claude/skills/nomade-memory/SKILL.md');
  for (const word of ['vault_bootstrap_memory', 'project_map', 'project_resume', 'token']) assert.ok(text.includes(word), word);
});

test('instructions are bilingual', async () => {
  const text = await read('plugins/claude/INSTRUCTIONS.md');
  const [fr, en] = [text.indexOf('## Français'), text.indexOf('## English')];
  assert.ok(fr >= 0 && en > fr);
  assert.ok(text.slice(fr, en).includes('project_resume') && text.slice(en).includes('project_resume'));
});

test('commands have front matter and reference their tools', async () => {
  for (const name of ['connect', 'status', 'resume']) {
    assert.match(await read(`plugins/claude/commands/${name}.md`), /^---\ndescription: .+\n/, name);
  }
  const connect = await read('plugins/claude/commands/connect.md');
  assert.ok(connect.includes('check-instance.mjs') && connect.includes('nomade-connect'));
  const resume = await read('plugins/claude/commands/resume.md');
  assert.match(resume, /argument-hint:/);
  assert.ok(resume.includes('project_resume'));
});

test('connect skill covers client, limits and secrets', async () => {
  const text = await read('plugins/claude/skills/nomade-connect/SKILL.md');
  assert.match(text, /^---\nname: nomade-connect\n/);
  for (const word of ['nomade-home-claude', 'claude.ai', 'V1.1', 'secret']) assert.ok(text.includes(word), word);
});

test('guide is bilingual, has expert values and is linked', async () => {
  const guide = await read('docs/guide/connecter-claude.md');
  assert.ok(guide.includes('## English') && guide.includes('Expert'));
  for (const value of ['/vault/mcp', 'nomade-home-claude', 'https://claude.ai/api/mcp/auth_callback', 'mcp:read']) assert.ok(guide.includes(value), value);
  for (const page of ['docs/guide/index.md', 'docs/guide/connecter-une-ia.md', 'README.md']) {
    assert.ok((await read(page)).includes('connecter-claude.md'), page);
  }
  for (const [, target] of guide.matchAll(/\]\((?!https?:|#)([^)#]+)(?:#[^)]*)?\)/g)) {
    await stat(join(root, 'docs/guide', target));
  }
});
