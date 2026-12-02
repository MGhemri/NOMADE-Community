#!/usr/bin/env node
// Install NOMADE Home for Antigravity: shared skill + MCP server entry.
// Usage: node install.mjs <address> [--home <dir>]. No secret is read or written.
import {copyFile, mkdir, readFile, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {checkInstance} from './check-instance.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const SERVER_KEY = 'nomade_read';

export async function installAntigravity(address, {home = homedir(), fetchImpl, timeoutMs} = {}) {
  const check = await checkInstance(address, {client: 'antigravity', fetchImpl, timeoutMs});
  if (!check.ok) return check;
  const {url, clientId} = check.connector;
  const configPath = join(home, '.gemini', 'config', 'mcp_config.json');
  let config = {};
  try { config = JSON.parse(await readFile(configPath, 'utf8')); } catch (error) {
    if (error.code !== 'ENOENT') return {ok: false, code: 'CONFIG_INVALID', message: `${configPath} is not valid JSON; fix or move it, nothing was changed.`};
  }
  if (!config || typeof config !== 'object' || Array.isArray(config) || (config.mcpServers !== undefined && (typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers)))) {
    return {ok: false, code: 'CONFIG_INVALID', message: `${configPath} has an unexpected shape; nothing was changed.`};
  }
  await mkdir(dirname(configPath), {recursive: true});
  try { await copyFile(configPath, configPath + '.bak'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  config.mcpServers = {...config.mcpServers, [SERVER_KEY]: {serverUrl: url, oauth: {clientId}}};
  await writeFile(configPath, JSON.stringify(config, null, 2) + '\n');
  const skillDir = join(home, '.gemini', 'skills', 'nomade-memory');
  await mkdir(skillDir, {recursive: true});
  await copyFile(join(here, '..', 'skills', 'nomade-memory', 'SKILL.md'), join(skillDir, 'SKILL.md'));
  return {ok: true, configPath, skillDir, connector: check.connector};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const flag = args.indexOf('--home');
  const home = flag >= 0 ? args.splice(flag, 2)[1] : undefined;
  const result = await installAntigravity(args[0] ?? '', {home});
  if (!result.ok) {
    console.error(`${result.code}: ${result.message}`);
    process.exitCode = 1;
  } else {
    console.log(`NOMADE Home installed for Antigravity.\nMCP entry "${SERVER_KEY}" -> ${result.connector.url}\nConfig: ${result.configPath}\nSkill: ${result.skillDir}\nRestart Antigravity, then sign in on the NOMADE page when asked.`);
  }
}
