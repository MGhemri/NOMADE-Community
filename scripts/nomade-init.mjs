#!/usr/bin/env node
// First configuration of a NEW NOMADE installation (no project, no personal value).
//   nomade-init.mjs --config-dir <protected empty dir> --origin https://<your host> [--admin-port 8443]
//                   [--chatgpt-callback <URL recorded in your ChatGPT app>] [--claude] [--antigravity]
// Writes, never overwrites:
//   config.json           service configuration (keys generated locally, hashes of owner secrets only)
//   owner-bootstrap.json  one-time owner material (secret, console secret, TOTP key), mode 0600:
//                         read it once to take possession (TOTP + first passkey), then delete it.
// Nothing is sent anywhere. The database password is generated here; create the database
// account with it, then run scripts/nomade-migrate.mjs.
import {createHash, generateKeyPairSync, randomBytes} from 'node:crypto';
import {lstat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {HOME_SESSION_DEFAULT} from '../src/home-session-refresh.mjs';
import {homeConnectorIdentity, parseAntigravityHomeClient, parseChatGptHomeClient, parseClaudeHomeClient, antigravityClientId, claudeClientId} from '../src/home-connector-identity.mjs';
import {validateAdminUiConfig} from '../src/home-admin-wiring.mjs';

const value = () => randomBytes(32).toString('base64url');
const sha = v => createHash('sha256').update(v).digest('hex');

export async function initConfig({configDir, origin, adminPort = 8443, chatgptCallback, claude = false, antigravity = false, sessionRefresh = true}) {
  const identity = homeConnectorIdentity(origin); // canonical HTTPS DNS origin on 443, any domain
  const dir = await lstat(configDir);
  if (!dir.isDirectory() || dir.isSymbolicLink() || (dir.mode & 0o027)) throw Error('Use a protected configuration directory (no group write, no other access)');
  const ownerCredential = value(), adminCredential = value(), ownerTotpKey = value();
  const {privateKey} = generateKeyPairSync('rsa', {modulusLength: 2048});
  const config = {
    profile: 'home-connector-preview', origin: identity.origin, ownerTotpKey, ownerCredentialHash: sha(ownerCredential),
    cookieKey: value(), csrfKey: value(), encryptionKey: value(), introspectionSecret: value(),
    dbPassword: randomBytes(24).toString('hex'),
    jwks: {keys: [{...privateKey.export({format: 'jwk'}), use: 'sig', alg: 'RS256', kid: 'nomade-' + randomBytes(4).toString('hex')}]},
    adminUi: {enabled: true, adminTokenHash: sha(adminCredential), privatePort: adminPort}
  };
  if (chatgptCallback !== undefined) { config.chatgptClient = {clientId: 'nomade-home-chatgpt', redirectUri: chatgptCallback}; parseChatGptHomeClient(config.chatgptClient); }
  if (claude) { config.claudeClient = {clientId: claudeClientId, redirectUri: 'https://claude.ai/api/mcp/auth_callback', activation: randomBytes(16).toString('hex')}; parseClaudeHomeClient(config.claudeClient); }
  if (antigravity) { config.antigravityClient = {clientId: antigravityClientId, redirectUri: 'https://antigravity.google/oauth-callback', activation: randomBytes(16).toString('hex')}; parseAntigravityHomeClient(config.antigravityClient); }
  // Transparent sessions for every configured reader (bounded, revocable; set false to disable).
  if (sessionRefresh) {
    const readers = Object.entries({chatgpt: config.chatgptClient, claude: config.claudeClient, antigravity: config.antigravityClient}).filter(([, c]) => c);
    if (readers.length) config.sessionRefresh = Object.fromEntries(readers.map(([agent]) => [agent, {...HOME_SESSION_DEFAULT}]));
  } else config.sessionRefresh = false;
  validateAdminUiConfig(config.adminUi, {ownerCredentialHash: config.ownerCredentialHash, hasDocumentary: true});
  const bootstrap = {origin: identity.origin, console: 'https://' + identity.rpID + ':' + adminPort + '/admin',
    ownerCredential, adminCredential, ownerTotp: `otpauth://totp/NOMADE:owner?secret=${base32(Buffer.from(ownerTotpKey, 'base64url'))}&issuer=NOMADE`};
  // Bootstrap first, exclusive creation: a partial failure never loses the owner material.
  await writeFile(join(configDir, 'owner-bootstrap.json'), JSON.stringify(bootstrap, null, 1) + '\n', {mode: 0o600, flag: 'wx'});
  await writeFile(join(configDir, 'config.json'), JSON.stringify(config, null, 1) + '\n', {mode: 0o640, flag: 'wx'});
  return {config, bootstrapFile: join(configDir, 'owner-bootstrap.json')};
}

function base32(buf) {
  const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, v = 0, out = '';
  for (const b of buf) { v = (v << 8) | b; bits += 8; while (bits >= 5) { out += a[(v >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += a[(v << (5 - bits)) & 31];
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const {values: v} = parseArgs({options: {'config-dir': {type: 'string'}, origin: {type: 'string'}, 'admin-port': {type: 'string'},
    'chatgpt-callback': {type: 'string'}, claude: {type: 'boolean'}, antigravity: {type: 'boolean'}, 'no-session-refresh': {type: 'boolean'}}});
  try {
    if (!v['config-dir'] || !v.origin) throw Error('--config-dir and --origin are required');
    const {bootstrapFile} = await initConfig({configDir: v['config-dir'], origin: v.origin, adminPort: v['admin-port'] ? Number(v['admin-port']) : 8443,
      chatgptCallback: v['chatgpt-callback'], claude: v.claude === true, antigravity: v.antigravity === true, sessionRefresh: v['no-session-refresh'] !== true});
    console.log('NOMADE configuration written. Owner one-time material: ' + bootstrapFile + ' (read once, then delete).');
  } catch (e) { console.error('Initialisation refused: ' + String(e.message).slice(0, 200)); process.exitCode = 1; }
}
