#!/usr/bin/env node
// One-time, offline enrollment of the console settings for an existing runner.
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {chmod, chown, lstat, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {agentPolicyFilename, defaultAgentMemory, MEMORY_ASSISTANTS} from '../src/home-agent-memory.mjs';
import {HOME_PROPOSERS} from '../src/home-agent-ids.mjs';
import {validatePolicy} from '../src/doc-applier.mjs';

const root = '/etc/nomade';
const config = join(root, 'config.json');
const runner = join(root, 'runner.json');
const policy = join(root, 'policy.json');
const json = value => JSON.stringify(value, null, 2) + '\n';

async function protectedConfig(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.uid !== 0 || (info.mode & 0o037))
    throw Error('Protected root-owned configuration required');
  const raw = await readFile(path, 'utf8');
  return {path, raw, info, data: JSON.parse(raw)};
}

async function stage(path, content, uid, gid, mode) {
  await writeFile(path, content, {flag: 'wx', mode});
  await chown(path, uid, gid);
  await chmod(path, mode);
}

async function migrate() {
  if (process.getuid?.() !== 0) throw Error('Run as root after stopping Home and the publication runner');
  for (const unit of ['nomade-home.service', 'nomade-owner-runner.service', 'nomade-owner-runner.timer']) {
    const state = execFileSync('systemctl', ['show', '-p', 'ActiveState', '--value', unit], {encoding: 'utf8'}).trim();
    if (state !== 'inactive') throw Error('Home and the publication runner must be stopped');
  }
  const [c, r, p] = await Promise.all([config, runner, policy].map(protectedConfig));
  if (c.data.agentMemory === true && r.data.agent_memory === true) return false;
  if (c.data.profile !== 'home-connector-preview' || c.data.identities === 'legacy' ||
      !c.data.propose?.enabled || !c.data.autoPublish?.enabled || r.data.writer !== 'nomade-markdown' ||
      r.data.policy !== policy || !Number.isSafeInteger(r.data.service_uid) || r.data.service_uid <= 0 ||
      r.data.authorization?.grants?.refresh_state !== '/var/lib/nomade/refresh/refresh-state.json') {
    throw Error('Expected an existing, generic Home installation with the native runner');
  }
  const settings = defaultAgentMemory();
  const previous = validatePolicy(p.data);
  for (const name of MEMORY_ASSISTANTS) {
    const actor = HOME_PROPOSERS[name].agent;
    const grant = Object.hasOwn(previous.agents, actor) ? previous.agents[actor] : null;
    const canCreate = previous.project_creation?.agents.includes(actor) ?? false;
    settings[name] = {deposit: Boolean(grant) || canCreate, create: canCreate, projects: grant?.projects ?? [],
      reports_per_day: Math.min(grant?.max_per_day ?? 5, 50),
      projects_per_day: previous.project_creation?.limits?.[actor] ?? previous.project_creation?.max_per_day ?? 1};
  }
  const allActors = MEMORY_ASSISTANTS.map(name => HOME_PROPOSERS[name].agent);
  const nextPolicy = validatePolicy({...previous, project_creation: {agents: allActors, max_per_day: previous.project_creation?.max_per_day ?? 1}});
  const refresh = dirname(r.data.authorization.grants.refresh_state);
  const memoryFile = join(refresh, agentPolicyFilename);
  const suffix = '.before-agent-memory-' + randomUUID();
  const replacements = [[p, nextPolicy], [r, {...r.data, agent_memory:true}], [c, {...c.data, agentMemory:true}]];
  const committed = [];
  let seeded = false;
  try {
    for (const [file, data] of replacements) {
      await stage(file.path + suffix, file.raw, 0, 0, 0o600);
      await stage(file.path + suffix + '.next', json(data), file.info.uid, file.info.gid, file.info.mode & 0o777);
    }
    await stage(memoryFile + suffix, json(settings), r.data.service_uid, r.data.service_gid, 0o600);
    const existing = await lstat(memoryFile).then(() => true, error => { if (error.code !== 'ENOENT') throw error; return false; });
    if (existing) throw Error('Assistant policy already exists');
    await rename(memoryFile + suffix, memoryFile);
    seeded = true;
    for (const [file] of replacements) {
      await rename(file.path + suffix + '.next', file.path);
      committed.push(file);
    }
  } catch (error) {
    if (seeded) await rm(memoryFile, {force:true});
    for (const file of committed.reverse()) {
      await chown(file.path + suffix, file.info.uid, file.info.gid);
      await chmod(file.path + suffix, file.info.mode & 0o777);
      await rename(file.path + suffix, file.path);
    }
    throw error;
  } finally {
    await rm(memoryFile + suffix, {force:true});
    for (const [file] of replacements) await rm(file.path + suffix + '.next', {force:true});
  }
  return true;
}

try {
  console.log(await migrate() ? 'Agent memory enabled. Restart Home and its publication timer.' : 'Agent memory already configured.');
} catch (error) {
  console.error(String(error.message).slice(0, 180));
  process.exitCode = 1;
}
