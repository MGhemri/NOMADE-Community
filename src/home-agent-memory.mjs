import {randomUUID, createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open, rename, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {problem} from './operation-journal.mjs';
import {HOME_PROPOSERS} from './home-agent-ids.mjs';
import {SYSTEM_PROJECT_ID} from './project-map.mjs';
import {REPORTS_ROOT} from './doc-report.mjs';

export const MEMORY_ASSISTANTS = Object.freeze(['chatgpt', 'claude', 'antigravity']);
export const agentPolicyFilename = 'agent-memory.json';
const projectId = /^[a-z0-9][a-z0-9_-]{1,48}$/;
const keys = ['create', 'deposit', 'projects', 'projects_per_day', 'reports_per_day'];
const defaults = {deposit: true, create: false, projects: null, projects_per_day: 1, reports_per_day: 5};

export function defaultAgentMemory() {
  return Object.fromEntries(MEMORY_ASSISTANTS.map(name => [name, {...defaults}]));
}

function validSettings(value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join() === keys.join() &&
    typeof value.deposit === 'boolean' && typeof value.create === 'boolean' &&
    Number.isSafeInteger(value.projects_per_day) && value.projects_per_day >= 1 && value.projects_per_day <= 20 &&
    Number.isSafeInteger(value.reports_per_day) && value.reports_per_day >= 1 && value.reports_per_day <= 50 &&
    (value.projects === null || Array.isArray(value.projects) && value.projects.length <= 50 &&
      new Set(value.projects).size === value.projects.length &&
      value.projects.every(id => typeof id === 'string' && id !== SYSTEM_PROJECT_ID && projectId.test(id)));
}

export function memoryProjects(map) {
  return map?.projects?.filter(p => p.id !== SYSTEM_PROJECT_ID && p.kind !== 'system') ?? [];
}

export function openAgentMemoryPolicy(directory, uid = process.getuid?.()) {
  const file = join(directory, agentPolicyFilename);
  let pending = Promise.resolve();
  async function read() {
    const input = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await input.stat();
      if (!info.isFile() || info.uid !== uid || info.nlink !== 1 || (info.mode & 0o077) || info.size > 16384)
        throw Error('Invalid agent memory policy file');
      const raw = await input.readFile('utf8');
      const agents = JSON.parse(raw);
      if (!agents || Object.keys(agents).length !== MEMORY_ASSISTANTS.length ||
        !MEMORY_ASSISTANTS.every(name => Object.hasOwn(agents, name) && validSettings(agents[name])))
        throw Error('Invalid agent memory policy');
      return {agents, revision: createHash('sha256').update(raw).digest('hex')};
    } finally { await input.close(); }
  }

  return {
    read,
    update({target, settings, revision} = {}, map) {
      const change = pending.then(async () => {
        if (!MEMORY_ASSISTANTS.includes(target) && target !== 'all' || !validSettings(settings) ||
          typeof revision !== 'string' || (settings.projects ?? []).some(id => !memoryProjects(map).some(p => p.id === id)))
          throw problem(400, 'Invalid assistant policy');
        const current = await read();
        if (revision !== current.revision) throw problem(409, 'Assistant policy changed, reload the page');
        const agents = current.agents;
        for (const name of target === 'all' ? MEMORY_ASSISTANTS : [target]) agents[name] = settings;
        const temp = file + '.' + randomUUID();
        try {
          await writeFile(temp, JSON.stringify(agents, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
          await rename(temp, file);
        } finally { await rm(temp, {force: true}); }
        return read();
      });
      pending = change.catch(() => {});
      return change;
    }
  };
}

// The owner policy may authorize only projects in the pinned map. Preserve the
// directories and retention of existing publications even after deposition stops.
export function runnerAgentMemoryPolicy(policy, settings, map) {
  const projects = {...policy.projects};
  const agents = {...policy.agents};
  const published = new Set(policy.publication.projects);
  const approvedProjects = memoryProjects(map).filter(p => projectId.test(p.id));
  const approved = approvedProjects.map(p => p.id);
  const creators = {};
  const eligible = new Set(policy.project_creation?.agents ?? []);
  for (const name of MEMORY_ASSISTANTS) {
    const rule = settings[name];
    const actor = HOME_PROPOSERS[name].agent;
    delete agents[actor];
    if (!rule.deposit) continue;
    if (rule.create && eligible.has(actor)) creators[actor] = rule.projects_per_day;
    const scope = approved.filter(id => rule.projects === null || rule.projects.includes(id));
    for (const id of scope) {
      if (!Object.hasOwn(projects, id)) projects[id] = {reports_dir: REPORTS_ROOT + id + '/'};
      published.add(id);
    }
    agents[actor] = {projects: scope, max_per_day: rule.reports_per_day, max_bytes_per_day: Math.min(rule.reports_per_day * 32768, policy.agents[actor]?.max_bytes_per_day ?? Infinity)};
  }
  // Previously applied reports remain carried when permissions are reduced.
  for (const {id, notes} of approvedProjects) {
    const reportsDir = REPORTS_ROOT + id + '/';
    if (!notes?.includes(reportsDir + 'Synthese_Rapports_IA.md')) continue;
    if (!Object.hasOwn(projects, id)) projects[id] = {reports_dir: reportsDir};
    published.add(id);
  }
  return {...policy, projects, agents, publication: {...policy.publication, projects: [...published]},
    project_creation: {agents: Object.keys(creators), max_per_day: policy.project_creation?.max_per_day ?? 3, limits: creators}};
}
