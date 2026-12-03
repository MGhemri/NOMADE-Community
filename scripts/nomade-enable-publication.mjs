#!/usr/bin/env node
import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {chown, chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile} from 'node:fs/promises';
import {isAbsolute, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {promisify} from 'node:util';
import {validatePolicy} from '../src/doc-applier.mjs';
import {prepareTreeMirror} from '../src/doc-owner-runner.mjs';
import {homeConnectorIdentity, parseAntigravityHomeClient, parseChatGptHomeClient, parseClaudeHomeClient} from '../src/home-connector-identity.mjs';
import {documentaryConfig} from '../src/home-documentary-profile.mjs';
import {openHomeLocalVaultSnapshot} from '../src/home-local-vault.mjs';
import {homeProposeConfig, HOME_PROPOSERS} from '../src/home-propose-profile.mjs';
import {agentPolicyFilename, defaultAgentMemory, MEMORY_ASSISTANTS} from '../src/home-agent-memory.mjs';
import {assertVaultAllowed, parseVaultAuthorization} from '../src/vault-authorization.mjs';

const run = promisify(execFile);
const database = 'nomade_home_connector';
const json = value => JSON.stringify(value, null, 2) + '\n';

export function publicationPlan({configDir, dataDir, config, settings, profile, policy, vaultAuthorization, serviceGid, serviceUid,
  proposers, projectCreators, nativeAgents = false}) {
  for (const path of [configDir, dataDir]) {
    if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path || /[\r\n\0]/.test(path)) throw Error('Canonical installation directory required');
  }
  homeConnectorIdentity(config.origin);
  if (config.profile !== 'home-connector-preview' || config.identities === 'legacy' ||
      config.propose !== undefined || config.durable !== undefined || config.autoPublish !== undefined ||
      !/^[0-9a-f]{48}$/.test(config.dbPassword) || !/^[A-Za-z0-9_-]{43}$/.test(config.encryptionKey)) {
    throw Error('Publication setup requires an unmodified configuration of a new installation');
  }
  if (!Number.isSafeInteger(serviceGid) || !Number.isSafeInteger(serviceUid) || serviceGid <= 0 || serviceUid <= 0) {
    throw Error('Dedicated unprivileged service user and group required');
  }
  const auth = parseVaultAuthorization(vaultAuthorization);
  const vault = join(dataDir, 'vault'), generations = join(dataDir, 'generations');
  if (auth?.root !== vault || auth.anchorCommit !== profile.commit || profile.root !== join(generations, profile.commit)) {
    throw Error('Use the initial pinned generation of the new NOMADE vault');
  }
  const {chatgpt, claude, antigravity} = settings;
  const documentary = documentaryConfig({documentary: profile}, chatgpt, claude, antigravity);
  if (nativeAgents) proposers = projectCreators = Object.keys(settings).filter(name => settings[name]);
  if (!Array.isArray(proposers) || !Array.isArray(projectCreators)) throw Error('Explicit proposer and project creation choices required');
  const db = {host: '127.0.0.1', port: 3306, user: database, password: config.dbPassword, database};
  const proposer = {enabled: true, store: 'mariadb', documentaryConsent: documentary.consent, policyVersion: policy.version,
    maxDrafts: 100, identities: [...proposers], ...(projectCreators.length ? {projectInitIdentities: [...projectCreators]} : {})};
  homeProposeConfig({...config, propose: proposer}, chatgpt, documentary, {claude, antigravity});
  if (projectCreators.length && policy.project_creation !== undefined) throw Error('Project creation is already configured');
  const updatedPolicy = validatePolicy({...policy, ...(projectCreators.length ? {
    project_creation: {agents: (nativeAgents ? MEMORY_ASSISTANTS : projectCreators).map(name => HOME_PROPOSERS[name].agent), max_per_day: 3}
  } : {})});
  const refresh = join(dataDir, 'refresh'), runner = join(dataDir, 'runner'), reference = join(dataDir, 'reference');
  const refreshState = join(refresh, 'refresh-state.json'), heartbeatFile = join(refresh, 'runner-heartbeat.json');
  const publishEnv = {NOMADE_HOME_REFRESH_DIR: refresh, NOMADE_HOME_REFERENCE_REPO: reference};
  const nextConfig = {...config, ...(nativeAgents ? {agentMemory: true} : {}), propose: proposer, autoPublish: {enabled: true, heartbeatFile, maxAgeSeconds: 900}};
  return {nextConfig, updatedPolicy, publishEnv, exportConfig: {authorization: {encryptionKey: config.encryptionKey}, db},
    runnerConfig: {
      vault, ...(nativeAgents ? {agent_memory: true} : {}), export_dir: join(dataDir, 'drafts'), state_dir: join(dataDir, 'applicator'), releases_dir: generations,
      runner_dir: runner, policy: join(configDir, 'policy.json'), vault_authorization: auth,
      authorization: {grants: {db, refresh_state: refreshState}}, reference_repo: reference, service_gid: serviceGid, service_uid: serviceUid,
      base_dir: profile.root, base_pin: documentary, writer: 'nomade-markdown', backup_ref: auth.anchorCommit,
      export_command: [process.execPath, join(import.meta.dirname, 'export-vault-proposals.mjs'), '--config', join(configDir, 'export.json'), '--out', join(dataDir, 'drafts')],
      home: {profile_file: join(configDir, 'documentary', 'documentary.json'), order_file: join(refresh, 'refresh-order.json'),
        refresh_state: refreshState, signal_unit: 'nomade-home.service', wait_seconds: 30}, heartbeat_file: heartbeatFile
    }};
}

async function protectedJson(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.uid !== 0 || info.nlink !== 1 || (info.mode & 0o037)) throw Error('Root-owned protected JSON required');
  return JSON.parse(await readFile(file, 'utf8'));
}

export async function enablePublication({configDir, dataDir, serviceGid, serviceUid, proposers, projectCreators = [], nativeAgents = false}) {
  if (process.getuid?.() !== 0) throw Error('Run the installation setup as root');
  for (const path of [configDir, dataDir]) {
    const info = await lstat(path);
    if (!info.isDirectory() || await realpath(path) !== path || info.uid !== 0 || (info.mode & 0o022)) throw Error('Installation directories must be protected and root-owned');
  }
  const configFile = join(configDir, 'config.json'), policyFile = join(configDir, 'policy.json');
  const [config, policy, vaultAuthorization, profile] = await Promise.all([
    protectedJson(configFile), protectedJson(policyFile), protectedJson(join(configDir, 'vault-authorization.json')),
    protectedJson(join(configDir, 'documentary', 'documentary.json'))
  ]);
  const settings = {chatgpt: parseChatGptHomeClient(config.chatgptClient), claude: parseClaudeHomeClient(config.claudeClient),
    antigravity: parseAntigravityHomeClient(config.antigravityClient)};
  const plan = publicationPlan({configDir, dataDir, config, settings, profile, policy, vaultAuthorization, serviceGid, serviceUid, proposers, projectCreators, nativeAgents});
  const c = plan.runnerConfig;
  await assertVaultAllowed({vaultRoot: c.vault, authorization: c.vault_authorization});
  const vaultInfo = await lstat(c.vault);
  if (vaultInfo.uid !== 0 || (vaultInfo.mode & 0o077)) throw Error('New application vault must be private to root');
  const snapshot = await openHomeLocalVaultSnapshot(profile.root, {pin: profile});
  await snapshot.assertPins();
  for (const path of [dataDir, configDir, join(configDir, 'documentary'), c.releases_dir]) {
    if (await realpath(path) !== path) throw Error('Unsafe installation directory');
    await chown(path, 0, serviceGid);
    await chmod(path, 0o750);
  }

  for (const path of [c.export_dir, c.state_dir, c.runner_dir]) {
    await mkdir(path, {recursive: true, mode: 0o700});
    const info = await lstat(path);
    if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o077)) throw Error('Runner data directories must be private to root');
  }
  if (await lstat(c.reference_repo).then(info => !info.isDirectory() || info.isSymbolicLink(), error => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  })) throw Error('Unsafe documentary reference directory');
  for (const [path, owner, mode] of [[plan.publishEnv.NOMADE_HOME_REFRESH_DIR, serviceUid, 0o750], [join(dataDir, 'index'), serviceUid, 0o700]]) {
    await mkdir(path, {recursive: true, mode});
    if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw Error('Unsafe service directory');
    await chown(path, owner, serviceGid);
    await chmod(path, mode);
  }
  await prepareTreeMirror({vaultRoot: c.vault, referenceRepo: c.reference_repo, serviceGid});
  const install = [
    [join(configDir, 'export.json'), json(plan.exportConfig)],
    [join(configDir, 'runner.json'), json(c)],
    [join(configDir, 'publication.env'), Object.entries(plan.publishEnv).map(([key, value]) => key + '=' + JSON.stringify(value)).join('\n') + '\n']
  ];
  const created = [];
  const suffix = '.setup-' + randomBytes(6).toString('hex');
  try {
    for (const [file, contents] of install) {
      await writeFile(file, contents, {flag: 'wx', mode: 0o600});
      created.push(file);
    }
    if (nativeAgents) {
      const file = join(plan.publishEnv.NOMADE_HOME_REFRESH_DIR, agentPolicyFilename);
      await writeFile(file, json(defaultAgentMemory()), {flag: 'wx', mode: 0o600});
      created.push(file);
      await chown(file, serviceUid, serviceGid);
    }
    await writeFile(policyFile + suffix, json(plan.updatedPolicy), {flag: 'wx', mode: 0o640});
    await writeFile(configFile + suffix, json(plan.nextConfig), {flag: 'wx', mode: 0o640});
    await chown(configFile + suffix, 0, serviceGid);
    await chmod(configFile + suffix, 0o640);
    await rename(policyFile + suffix, policyFile);
    await rename(configFile + suffix, configFile);
  } catch (error) {
    for (const file of created) await rm(file, {force: true});
    throw error;
  } finally {
    await rm(policyFile + suffix, {force: true});
    await rm(configFile + suffix, {force: true});
  }
  return c;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const {values} = parseArgs({options: {'config-dir': {type: 'string', default: '/etc/nomade'},
      'data-dir': {type: 'string', default: '/var/lib/nomade'}, proposer: {type: 'string', multiple: true},
      'project-creator': {type: 'string', multiple: true}, 'native-agents': {type: 'boolean'}}});
    const id = async flag => Number((await run('id', [flag, 'nomade'])).stdout.trim());
    await enablePublication({configDir: values['config-dir'], dataDir: values['data-dir'], serviceGid: await id('-g'), serviceUid: await id('-u'),
      proposers: values.proposer ?? [], projectCreators: values['project-creator'] ?? [], nativeAgents: values['native-agents'] === true});
    console.log('NOMADE publication configured. Start the Home service, then enable the publication timer.');
  } catch {
    console.error('Publication setup refused. Check the protected initial vault, configured clients and requested authorizations.');
    process.exitCode = 1;
  }
}
