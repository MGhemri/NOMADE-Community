#!/usr/bin/env node
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {homeConnectorIdentity, parseAntigravityHomeClient, parseChatGptHomeClient, parseClaudeHomeClient} from '../src/home-connector-identity.mjs';
import {HOME_MEMORY_CLIENTS} from '../src/home-agent-ids.mjs';
import {HOME_PROPOSERS} from '../src/home-propose-profile.mjs';
import {homeMemoryAuthorizationScopes, homeReaderAuthorizationScopes, parseHomeSessionRefresh} from '../src/home-session-refresh.mjs';

// Allow-list connection settings. Never copy the server configuration, activation pins or credentials.
export function clientProfiles(config) {
  const identity = homeConnectorIdentity(config.origin);
  const readers = {
    chatgpt: parseChatGptHomeClient(config.chatgptClient),
    claude: parseClaudeHomeClient(config.claudeClient),
    antigravity: parseAntigravityHomeClient(config.antigravityClient)
  };
  const refresh = parseHomeSessionRefresh(config.sessionRefresh, readers);
  const proposerNames = config.propose?.enabled === true ? config.propose.identities ?? ['chatgpt'] : [];
  if (!Array.isArray(proposerNames) || new Set(proposerNames).size !== proposerNames.length ||
      proposerNames.some(name => !Object.hasOwn(readers, name) || !readers[name])) throw Error('Proposal identities must be configured readers');

  const files = new Map();
  for (const [name, reader] of Object.entries(readers)) {
    if (!reader) continue;
    const thatClient = (clientId, url, scope) => ({
      url, transport: 'streamable-http',
      oauth: {clientId, redirectUri: reader.redirectUri, scope, pkce: true, issuer: identity.origin}
    });
    const read = thatClient(reader.clientId, identity.resource, homeReaderAuthorizationScopes(refresh, reader.clientId).join(' '));
    const propose = proposerNames.includes(name) ? thatClient(HOME_PROPOSERS[name].client, identity.proposeResource, 'mcp:propose') : null;
    const memoryScopes = homeMemoryAuthorizationScopes(config.sessionRefresh !== false, ['mcp:read', 'mcp:propose']);
    const memory=config.agentMemory===true&&propose?thatClient(HOME_MEMORY_CLIENTS[name], identity.resource, memoryScopes.join(' ')):null;
    files.set(name + '/connector.json', memory ? {memory} : {read, ...(propose ? {propose} : {})});
    if (name === 'antigravity') {
      const entry = connector => ({serverUrl: connector.url, oauth: {clientId: connector.oauth.clientId}});
      files.set(name + '/mcp_config.json', {mcpServers: {
        ...(memory ? {nomade:entry(memory)} : {nomade_read: entry(read), ...(propose ? {nomade_propose: entry(propose)} : {})})
      }});
    }
  }
  return files;
}

export async function writeClientProfiles(config, output) {
  const files = clientProfiles(config);
  if (files.size === 0) throw Error('Configure at least one client before exporting its settings');
  const out = resolve(output);
  // Exclusive reservation prevents silent replacement of an existing pack, even if empty.
  await mkdir(out, {mode: 0o700});
  try {
    for (const [path, content] of files) {
      const target = join(out, path);
      await mkdir(dirname(target), {recursive: true});
      await writeFile(target, JSON.stringify(content, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
    }
  } catch (error) {
    // The output was created exclusively by this invocation.
    await rm(out, {recursive: true, force: true});
    throw error;
  }
  return files.size;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const {values} = parseArgs({options: {config: {type: 'string'}, out: {type: 'string'}}});
    if (!values.config || !values.out) throw Error('--config and --out are required');
    const config = JSON.parse(await readFile(values.config, 'utf8'));
    const count = await writeClientProfiles(config, values.out);
    console.log(`NOMADE client profiles generated (${count} files)`);
  } catch {
    console.error('Client profile generation refused. Check the configuration and use a new output directory.');
    process.exitCode = 1;
  }
}
