import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {checkInstance, normalizeInstance} from '../plugins/claude/scripts/check-instance.mjs';

const listen = handler => new Promise(resolve => {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1', () => resolve({server, origin: `http://127.0.0.1:${server.address().port}`}));
});
const nomade = (req, res) => {
  if (req.url === '/.well-known/oauth-protected-resource/vault/mcp') {
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({resource: `http://${req.headers.host}/vault/mcp`}));
  }
  if (req.url === '/vault/mcp') {
    res.statusCode = 401;
    res.setHeader('www-authenticate', 'Bearer resource_metadata="x"');
    return res.end('{}');
  }
  res.statusCode = 404;
  res.end();
};

test('valid instance returns connector values', async () => {
  const {server, origin} = await listen(nomade);
  try {
    const result = await checkInstance(origin + '/');
    assert.equal(result.ok, true);
    assert.deepEqual(result.connector, {name: 'NOMADE', url: origin + '/vault/mcp', clientId: 'nomade-home-claude', redirectUri: 'https://claude.ai/api/mcp/auth_callback', scope: 'mcp:read'});
  } finally { server.close(); }
});

test('path, trailing slash and mcp suffix normalise to the same origin', () => {
  for (const input of ['https://h.example', 'https://h.example/', 'https://h.example/vault/mcp', 'https://h.example/vault/mcp/?a=1']) {
    assert.equal(normalizeInstance(input).mcpUrl, 'https://h.example/vault/mcp');
  }
});

test('non-local http is refused', () => {
  assert.throws(() => normalizeInstance('http://example.com'), /INSTANCE_NOT_HTTPS/);
  assert.doesNotThrow(() => normalizeInstance('http://localhost:3000'));
});

test('credentials are refused and never echoed', () => {
  assert.throws(() => normalizeInstance('https://user:hunter2secret@h.example'), error => {
    assert.match(error.message, /INSTANCE_HAS_CREDENTIALS/);
    assert.doesNotMatch(error.message, /hunter2secret/);
    return true;
  });
});

test('garbage input is invalid', () => {
  assert.throws(() => normalizeInstance('not a url'), /INSTANCE_INVALID/);
});

test('html answer is not a NOMADE instance', async () => {
  const {server, origin} = await listen((req, res) => { res.setHeader('content-type', 'text/html'); res.end('<html></html>'); });
  try {
    const result = await checkInstance(origin);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'NOT_NOMADE');
  } finally { server.close(); }
});

test('closed port is unreachable', async () => {
  const {server, origin} = await listen(nomade);
  await new Promise(resolve => server.close(resolve));
  const result = await checkInstance(origin);
  assert.deepEqual([result.ok, result.code], [false, 'UNREACHABLE']);
});

test('slow server times out', async () => {
  const {server, origin} = await listen(() => {});
  try {
    const result = await checkInstance(origin, {timeoutMs: 150});
    assert.deepEqual([result.ok, result.code], [false, 'TIMEOUT']);
  } finally { server.closeAllConnections(); server.close(); }
});

test('client option selects the predefined client', async () => {
  const {server, origin} = await listen(nomade);
  try {
    const agy = await checkInstance(origin, {client: 'antigravity'});
    assert.deepEqual([agy.connector.clientId, agy.connector.redirectUri], ['nomade-home-antigravity', 'https://antigravity.google/oauth-callback']);
    const gpt = await checkInstance(origin, {client: 'chatgpt'});
    assert.deepEqual([gpt.connector.clientId, gpt.connector.redirectUri], ['nomade-home-chatgpt', null]);
    assert.equal((await checkInstance(origin, {client: 'other'})).code, 'UNKNOWN_CLIENT');
  } finally { server.close(); }
});

test('discovery alone cannot validate a foreign or broken MCP endpoint', async () => {
 for(const foreign of [true,false]){
  const {server,origin}=await listen((req,res)=>{
   if(req.url.startsWith('/.well-known/')){
    res.setHeader('content-type','application/json');
    return res.end(JSON.stringify({resource:foreign?'https://other.example/vault/mcp':`http://${req.headers.host}/vault/mcp`}));
   }
   res.statusCode=404;res.end();
  });
  try{assert.equal((await checkInstance(origin)).code,'NOT_NOMADE');}finally{server.close();}
 }
});
