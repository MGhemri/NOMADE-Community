// N0 candidate (proposal only, not applied): measure the project map
// (vault_bootstrap_memory mode=project_map) as the REAL makeServer sends it,
// historical double representation vs single text block, on a fictional
// 11-project map; plus a compact-JSON variant measured off the wire.
// Usage: node packages/nomade-context/bench/n0.mjs [--json out.json]
import {createHash, randomBytes} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {makeServer, parseAgents} from '../../../src/server.mjs';
import {MemoryVaultReader} from '../fixtures/memory-reader.mjs';
import {ApprovedVaultMemory, vaultSpecs} from '../../../src/approved-vault-memory.mjs';
import {estimateTokens} from '../index.mjs';

const sha = s => createHash('sha256').update(s).digest('hex');
const NAMES = ['Atlas', 'Borealis', 'Cobalt', 'Dune', 'Écume', 'Fougère', 'Givre', 'Halo', 'Iris', 'Jade', 'Kélvin'];
const files = {}, projects = [];
NAMES.forEach((name, i) => {
  const id = name.normalize('NFKD').replace(/[^\w]/g, '').toLowerCase();
  const notes = [`02_Projets/${id}.md`, `02_Projets/${id}-journal.md`];
  for (const n of notes) files[n] = `# ${name}\n\nNote fictive ${n}.\n`;
  projects.push({id, name, aliases: i % 3 ? [] : [name + ' App'], status: i % 4 ? 'active' : 'paused', ...(i % 2 ? {} : {repo: `fiction/${id}`}), notes});
});
const commit = 'c'.repeat(40);
class MemoryReader extends MemoryVaultReader {
  constructor() { super(files, commit); }
}

async function serve(toolSpecs) {
  const token = randomBytes(32).toString('base64url');
  const agents = parseAgents(JSON.stringify([{id: 'reader', sha256: sha(token), scopes: ['read']}]));
  const memory = new ApprovedVaultMemory(new MemoryReader(), {projectMap: {schema_version: 1, approved_commit: commit, projects}, readerIds: ['reader']});
  const hosts = new Set();
  const server = makeServer({agents, hosts, memory, toolSpecs, mode: 'n0-bench', vaultOnly: true});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const address = '127.0.0.1:' + server.address().port; hosts.add(address);
  const url = 'http://' + address + '/vault/mcp';
  const headers = {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18'};
  // raw wire size of the tools/call response
  const res = await fetch(url, {method: 'POST', headers, body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'vault_bootstrap_memory', arguments: {mode: 'project_map'}}})});
  const wire = await res.text();
  // and the official SDK client reads it
  const client = new Client({name: 'n0-bench', version: '1'});
  await client.connect(new StreamableHTTPClientTransport(new URL(url), {requestInit: {headers: {Authorization: 'Bearer ' + token}}}));
  const r = await client.callTool({name: 'vault_bootstrap_memory', arguments: {mode: 'project_map'}});
  const value = JSON.parse(r.content[0].text);
  await client.close();
  await new Promise(r => server.close(r));
  return {wire, value, structured: r.structuredContent !== undefined};
}

const historical = await serve(vaultSpecs);
const single = await serve({...vaultSpecs, vault_bootstrap_memory: {...vaultSpecs.vault_bootstrap_memory, serialization: 'text'}});
if (JSON.stringify(historical.value) !== JSON.stringify(single.value)) throw Error('semantic map differs');
// compact: same map, documented defaults dropped (aliases [], status unknown, repo/relay null)
const compactMap = {...single.value, projects: single.value.projects.map(p => Object.fromEntries(Object.entries(p).filter(([k, v]) => !(Array.isArray(v) && !v.length) && v !== null && !(k === 'status' && v === 'unknown'))))};
const compactWire = JSON.stringify({result: {content: [{type: 'text', text: JSON.stringify(compactMap)}]}, jsonrpc: '2.0', id: 1});
const row = (name, wire, extra) => ({variant: name, bytes: Buffer.byteLength(wire), tokens_estimated: estimateTokens(wire).tokens, ...extra});
const results = {projects: projects.length, note: 'fictional map; token counts are the engine heuristic, not a ChatGPT measurement (left to Work/Cloud)',
  rows: [row('historical (text + structuredContent)', historical.wire, {structuredContent: historical.structured}),
    row('single text block (candidate)', single.wire, {structuredContent: single.structured}),
    row('compact JSON, single text (not served)', compactWire, {structuredContent: false})]};
const base = results.rows[0];
for (const r of results.rows) r.saving_vs_historical = `${Math.round(100 * (1 - r.tokens_estimated / base.tokens_estimated))} %`;
console.table(results.rows);
const out = process.argv.indexOf('--json');
if (out > 0) await writeFile(process.argv[out + 1], JSON.stringify(results, null, 1) + '\n');
