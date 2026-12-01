import {isInjection} from '../packages/nomade-context/src/markdown.mjs';
import {PROPOSAL_ROOT} from './doc-report.mjs';
import {scan} from './memory.mjs';
import {problem} from './operation-journal.mjs';
import {SYSTEM_PROJECT_ID} from './project-map.mjs';

const slug = /^[a-z0-9][a-z0-9-]{1,48}$/;
const reserved = /^(?:con|prn|aux|nul|(?:com|lpt)[1-9])$/;
const line = (text, limit) => typeof text === 'string' && text.length > 0 && text.length <= limit &&
  text.trim() === text && !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(text);
export const projectInitPrefix = PROPOSAL_ROOT + 'project-init-';
export const projectInitPath = id => `02_Projets/${id}.md`;

export function projectInit(args) {
  const {project_id: id, name, objective} = args;
  if (typeof id !== 'string' || !slug.test(id) || id === SYSTEM_PROJECT_ID || reserved.test(id) ||
      !line(name, 80) || !line(objective, 500)) throw problem(400, 'Invalid project id, name or objective');
  const content = `# ${name}\n\n## Objectif\n\n${objective}\n`;
  scan(content);
  if (isInjection(content)) throw problem(400, 'Invalid project description');
  return {id, name, path: projectInitPath(id), content, target: projectInitPrefix + id + '.md'};
}

export function parseProjectInit(target, content) {
  if (typeof target !== 'string' || !target.startsWith(projectInitPrefix) || !target.endsWith('.md')) {
    throw problem(400, 'Invalid project creation target');
  }
  const lines = content.split('\n');
  const record = projectInit({project_id: target.slice(projectInitPrefix.length, -3), name: lines[0].slice(2), objective: lines[4]});
  if (target !== record.target || content !== record.content) throw problem(400, 'Invalid project creation note');
  return record;
}

const label = name => name.normalize('NFKC').replace(/\s+/gu, ' ').toLowerCase();
export function projectExists(project, projects) {
  return projects.some(p => p.id === project.id || [p.name, ...(p.aliases ?? [])].some(name => label(name) === label(project.name)));
}
