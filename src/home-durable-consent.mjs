// Bounded DURABLE consent (owner decision of 30/11/2026; STRICT per-generation consent stays the default).
//
// The owner consents once to a PERIMETER anchored on an approved Git commit: client, redirect, scopes, projects,
// withheld paths, the base notes served, the reports directories and a versioned policy. A later generation keeps the
// same consent ONLY if it is a verified Git descendant of the anchor whose perimeter is unchanged except for
//   - report notes added under the approved reports directories, and
//   - the derived digest note of those directories.
// Anything else (new project, new or changed base note, other withheld set, other policy, other reports directory,
// a commit that is not a descendant, missing proof) is NOT conforming: the effective consent falls back to the strict
// per-generation value, every grant stops applying, and the owner must decide. Nothing here lengthens a token or a
// grant, and it never turns on public OAuth refresh: the OAuth session still expires on its own and a new
// authorization (owner login) is needed then; what is durable is the owner's approval of the perimeter.
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {SYSTEM_PROJECT_ID} from './project-map.mjs';

const sha = v => createHash('sha256').update(v).digest('hex');
const hex40 = /^[a-f0-9]{40}$/;
const DIGEST = 'Synthese_Rapports_IA.md';
const reportName = /^[a-z0-9][a-z0-9_-]{7,100}\.md$/;
export const DURABLE_VERSION = /^[A-Za-z0-9._-]{1,40}$/;

export function durableConfig(input) {
  if (input === undefined) return null;
  const keys = ['enabled', 'anchor', 'version', 'reports_dirs'];
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).sort().join() !== [...keys].sort().join() || input.enabled !== true
      || !hex40.test(input.anchor) || !DURABLE_VERSION.test(input.version) || !Array.isArray(input.reports_dirs) || !input.reports_dirs.length || input.reports_dirs.length > 8
      || input.reports_dirs.some(d => typeof d !== 'string' || !d.startsWith('01_Inbox/AI_Reports/') || !d.endsWith('/') || d.includes('//') || d.includes('..'))) throw Error('Invalid durable consent configuration');
  return Object.freeze({anchor: input.anchor, version: input.version, reportsDirs: Object.freeze([...input.reports_dirs].sort())});
}

const inReports = (path, dirs) => dirs.some(d => path.startsWith(d));

// Perimeter of a generation, read from its (hash-pinned) private snapshot directory.
export async function readPerimeter(root, reportsDirs, pin) {
  const deriveReportDirs = reportsDirs === undefined;
  const read = async (name, digest) => {
    const raw = await readFile(join(root, name));
    if (pin && sha(raw) !== digest) throw Error('Snapshot perimeter pin mismatch');
    return JSON.parse(raw);
  };
  const [manifest, map, policy] = await Promise.all([read('manifest.json', pin?.manifestSha256),
    read('project-map.json', pin?.projectMapSha256), read('mcp-policy.json', pin?.policySha256)]);
  if (!Array.isArray(manifest.notes) || !Array.isArray(map.projects) || !Array.isArray(policy.withheld_paths)) throw Error('Invalid snapshot metadata');
  if (deriveReportDirs) {
    const projects = map.projects.filter(p => p.id !== SYSTEM_PROJECT_ID);
    if (projects.some(p => !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(p.id))) throw Error('Invalid report project');
    reportsDirs = projects.map(p => '01_Inbox/AI_Reports/' + p.id + '/').sort();
  }
  const baseNotes = {};
  for (const n of manifest.notes) if (!inReports(n.path, reportsDirs)) baseNotes[n.path] = n.sha256;
  return {
    commit: manifest.commit,
    projects: map.projects.map(p => ({id: p.id, name: p.name, base_notes: p.notes.filter(x => !inReports(x, reportsDirs)).sort(), report_notes: p.notes.filter(x => inReports(x, reportsDirs)).sort()})).sort((a, b) => a.id.localeCompare(b.id)),
    withheld: [...policy.withheld_paths].sort(),
    base_notes: Object.fromEntries(Object.entries(baseNotes).sort(([a], [b]) => a.localeCompare(b))),
    report_paths: manifest.notes.map(n => n.path).filter(p => inReports(p, reportsDirs)).sort(),
    policy_version: policy.policy_version ?? null,
    derived: [...(policy.derived_paths ?? [])].sort(),
    ...(deriveReportDirs ? {reportsDirs} : {})
  };
}

// What the owner approves: everything except the report notes themselves.
const approved = p => ({projects: p.projects.map(x => ({id: x.id, name: x.name, base_notes: x.base_notes})), withheld: p.withheld, base_notes: p.base_notes, policy_version: p.policy_version});
export const perimeterDigest = p => sha(JSON.stringify(approved(p)));

export function durableConsent({cloud, config, perimeter}) {
  return sha(JSON.stringify(['durable-v1', cloud.clientId, cloud.redirectUri, ['mcp:read'], config.version, config.anchor, config.reportsDirs, perimeterDigest(perimeter), ...(cloud.activation ? [cloud.activation] : [])]));
}

export function durableGenerationConsent({config, perimeter}) {
  return sha(JSON.stringify(['durable-generation-v1', config.version, config.anchor, config.reportsDirs, perimeterDigest(perimeter)]));
}

// Pure: does `candidate` stay inside the approved perimeter `anchor`? `descendant` is the verified Git fact.
export function assessSuccessor({anchor, candidate, reportsDirs, descendant}) {
  const reasons = [];
  if (descendant !== true) reasons.push('not_a_verified_descendant');
  if (JSON.stringify(approved(candidate)) !== JSON.stringify(approved(anchor))) {
    const a = approved(anchor), c = approved(candidate);
    if (JSON.stringify(a.projects) !== JSON.stringify(c.projects)) reasons.push('projects_changed');
    if (JSON.stringify(a.withheld) !== JSON.stringify(c.withheld)) reasons.push('withheld_changed');
    if (JSON.stringify(a.base_notes) !== JSON.stringify(c.base_notes)) reasons.push('base_notes_changed');
    if (a.policy_version !== c.policy_version) reasons.push('policy_changed');
  }
  const declared = new Set(candidate.projects.flatMap(p => p.report_notes));
  for (const path of candidate.report_paths) {
    const name = path.split('/').at(-1), dir = reportsDirs.find(d => path.startsWith(d));
    if (!dir || path.slice(dir.length).includes('/') || !(reportName.test(name) || name === DIGEST)) { reasons.push('unapproved_report_path'); break; }
  }
  if (candidate.derived.some(p => !candidate.report_paths.includes(p) || !p.endsWith('/' + DIGEST))) reasons.push('unapproved_derived_path');
  if ([...declared].some(p => !candidate.report_paths.includes(p))) reasons.push('projection_outside_manifest');
  return {conforming: reasons.length === 0, reasons: [...new Set(reasons)]};
}
