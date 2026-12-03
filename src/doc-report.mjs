import {createHash} from 'node:crypto';
import {scan} from './memory.mjs';
import {validateRelayEvent} from '../packages/nomade-context/index.mjs';

// Structured AI progress report (schema 1, or NRP-lite schema 2: keyed decisions and
// targeted supersession, docs/NOMADE_NRP_LITE.md) and its single canonical Markdown
// rendering. A report is an agent claim, never owner truth. The renderer is
// deterministic and the applier re-renders what it parses, so any byte that is
// not produced by this module is rejected.
export const REPORT_SCHEMA = 1;
export const REPORT_SCHEMAS = Object.freeze([1, 2]);
export const DECISION_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// A reference is a served vault note, or a declared GitHub reference (never a proof by itself).
const REF_RE = /^(?:[^\s<>|*?"\\]{1,180}\.md|[A-Za-z0-9_.-]{1,64}\/[A-Za-z0-9_.-]{1,100}(?:@[a-f0-9]{7,40}|#\d{1,9}))$/;
export const MAX_REPORT_BYTES = 32768;
export const REPORTS_ROOT = '01_Inbox/AI_Reports/';
export const PROPOSAL_ROOT = '01_Inbox/AI_Proposals/';

const LISTS = [
  ['completed', 'Travaux réalisés', '- [x] '],
  ['decisions', 'Décisions', '- Décision : '],
  ['blockers', 'Blocages', '- Blocage : '],
  ['next_actions', 'Prochaines actions', '- [ ] '],
  ['references', 'Références', '- ']
];
const KEYED_PREFIX = '- Décision ', REF_PREFIX = '  - Réf. : ';
const KEYS = ['schema_version', 'project_id', 'mission', 'revision', 'at', 'source_ref', 'summary', 'supersedes', ...LISTS.map(l => l[0])];
const idRe = /^[a-z0-9][a-z0-9_-]{1,48}$/;
const missionRe = /^[A-Za-z0-9._-]{1,64}$/;
const reportIdRe = /^[a-f0-9]{16}$/;
const agentRe = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const isoRe = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const bad = why => Object.assign(new Error('Invalid report: ' + why), {status: 400});
const oneLine = (v, max) => typeof v === 'string' && v.trim() === v && v.length > 0 && v.length <= max && !/[\x00-\x1f\x7f\u2028\u2029]/.test(v);

export function validateReport(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw bad('object');
  if (Object.keys(r).some(k => !KEYS.includes(k))) throw bad('unknown field');
  if (!REPORT_SCHEMAS.includes(r.schema_version)) throw bad('schema_version');
  const v2 = r.schema_version === 2;
  if (!idRe.test(r.project_id)) throw bad('project_id');
  if (typeof r.mission !== 'string' || !missionRe.test(r.mission)) throw bad('mission (expected 1-64 ASCII letters, digits, dots, underscores or hyphens)');
  if (!Number.isSafeInteger(r.revision) || r.revision < 1 || r.revision > 9999) throw bad('revision');
  if (!isoRe.test(r.at) || Number.isNaN(Date.parse(r.at))) throw bad('at');
  if (!oneLine(r.source_ref, 300)) throw bad('source_ref');
  if (!oneLine(r.summary, 500)) throw bad('summary');
  const supersedes = r.supersedes ?? [];
  if (!Array.isArray(supersedes) || supersedes.length > 20) throw bad('supersedes');
  // Schema 2: only targeted {key, version}; replacing a whole report is refused at deposit.
  if (v2 ? supersedes.some(x => !x || typeof x !== 'object' || Array.isArray(x) || Object.keys(x).length !== 2 || !DECISION_KEY_RE.test(x.key) || !reportIdRe.test(x.version))
    : supersedes.some(x => !reportIdRe.test(x))) throw bad(v2 && supersedes.some(x => typeof x === 'string') ? 'supersedes: whole report' : 'supersedes');
  const out = {schema_version: r.schema_version, project_id: r.project_id, mission: r.mission, revision: r.revision, at: r.at,
    source_ref: r.source_ref, summary: r.summary, supersedes: v2 ? supersedes.map(x => Object.freeze({key: x.key, version: x.version})) : [...supersedes]};
  for (const [field] of LISTS) {
    const v = r[field] ?? [];
    if (!Array.isArray(v) || v.length > 50) throw bad(field);
    if (v2 && field === 'decisions') {
      const keys = new Set();
      for (const d of v) {
        if (!d || typeof d !== 'object' || Array.isArray(d) || Object.keys(d).some(k => !['key', 'text', 'refs'].includes(k)) || !DECISION_KEY_RE.test(d.key) || !oneLine(d.text, 500)) throw bad('decisions');
        if (keys.has(d.key)) throw bad('decisions: duplicate key');
        keys.add(d.key);
        const refs = d.refs ?? [];
        if (!Array.isArray(refs) || refs.length > 5 || refs.some(x => typeof x !== 'string' || !REF_RE.test(x)) || new Set(refs).size !== refs.length) throw bad('decisions: refs');
      }
      out.decisions = v.map(d => Object.freeze({key: d.key, text: d.text, ...(d.refs?.length ? {refs: [...d.refs]} : {})}));
      continue;
    }
    if (v.some(x => !oneLine(x, 500))) throw bad(field);
    out[field] = [...v];
  }
  // A targeted supersession carries the new value of the same key in this report.
  if (v2 && out.supersedes.some(x => !out.decisions.some(d => d.key === x.key))) throw bad('supersedes: key without decision');
  if (v2 && new Set(out.supersedes.map(x => x.key + '@' + x.version)).size !== out.supersedes.length) throw bad('supersedes: duplicate');
  scan(JSON.stringify(out));
  return Object.freeze(out);
}

export const reportId = report => createHash('sha256').update(JSON.stringify(KEYS.map(k => report[k] ?? null))).digest('hex').slice(0, 16);
export const reportSlug = report => `rpt-${report.project_id}-${report.at.slice(0, 10).replaceAll('-', '')}-${reportId(report).slice(0, 8)}`;

export function renderReportNote(input, {agent}) {
  const r = validateReport(input);
  if (!agentRe.test(agent)) throw bad('agent');
  const date = r.at.slice(0, 10);
  const v2 = r.schema_version === 2;
  const lines = ['---', `title: Rapport IA — ${r.project_id} — ${date}`, 'type: ai-report', `schema: ${r.schema_version}`,
    `project: ${r.project_id}`, `agent: ${agent}`, `mission: ${r.mission}`, `report_id: ${reportId(r)}`, `revision: ${r.revision}`,
    `supersedes: ${v2 ? r.supersedes.map(x => x.key + '@' + x.version).join(',') : r.supersedes.join(',')}`, `at: ${r.at}`, `source_ref: ${r.source_ref}`, 'trust: agent_claim', '---', '',
    `# Rapport IA ${r.project_id} ${date}`, '', `## État — ${date}`, '', `État : ${r.summary}`];
  for (const [field, heading, prefix] of LISTS) {
    if (!r[field].length) continue;
    lines.push('', `## ${heading}`, '', ...(v2 && field === 'decisions'
      ? r.decisions.flatMap(d => [`${KEYED_PREFIX}[${d.key}] : ${d.text}`, ...(d.refs ?? []).map(x => REF_PREFIX + x)])
      : r[field].map(x => prefix + x)));
  }
  const text = lines.join('\n') + '\n';
  if (Buffer.byteLength(text) > MAX_REPORT_BYTES) throw bad('too large');
  return text;
}

// Strict inverse of renderReportNote. Returns {report, agent}; the caller
// compares the authenticated author with `agent`.
export function parseReportNote(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_REPORT_BYTES) throw bad('size');
  const lines = text.split('\n');
  if (lines[0] !== '---') throw bad('front-matter');
  const end = lines.indexOf('---', 1);
  if (end < 0) throw bad('front-matter end');
  const fm = new Map();
  for (const line of lines.slice(1, end)) {
    const m = /^([a-z_]+): (.*)$/.exec(line);
    if (!m || fm.has(m[1])) throw bad('front-matter line');
    fm.set(m[1], m[2]);
  }
  const schema = Number(fm.get('schema'));
  if (fm.get('type') !== 'ai-report' || !REPORT_SCHEMAS.includes(schema) || fm.get('schema') !== String(schema) || fm.get('trust') !== 'agent_claim') throw bad('type');
  const v2 = schema === 2;
  const sections = new Map();
  let current = null;
  const stateRe = /^## État — \d{4}-\d\d-\d\d$/;
  for (const line of lines.slice(end + 1)) {
    const h = /^## (.+)$/.exec(line);
    if (h) { current = stateRe.test(line) ? 'state' : LISTS.find(l => l[1] === h[1])?.[0] ?? null; if (!current || sections.has(current)) throw bad('section'); sections.set(current, []); }
    else if (current && line) sections.get(current).push(line);
  }
  const stateLine = sections.get('state')?.[0];
  if (sections.get('state')?.length !== 1 || !stateLine.startsWith('État : ')) throw bad('state');
  const rawSupersedes = (fm.get('supersedes') ?? '').split(',').filter(Boolean);
  const report = {schema_version: schema, project_id: fm.get('project'), mission: fm.get('mission'), revision: Number(fm.get('revision')),
    at: fm.get('at'), source_ref: fm.get('source_ref'), summary: stateLine.slice(7),
    supersedes: v2 ? rawSupersedes.map(x => { const m = /^([^@]+)@([^@]+)$/.exec(x); if (!m) throw bad('supersedes'); return {key: m[1], version: m[2]}; }) : rawSupersedes};
  for (const [field, , prefix] of LISTS) {
    const items = sections.get(field) ?? [];
    if (v2 && field === 'decisions') {
      const out = [];
      for (const l of items) {
        const m = /^- Décision \[([^\]]+)\] : (.+)$/.exec(l);
        if (m) { out.push({key: m[1], text: m[2]}); continue; }
        if (!l.startsWith(REF_PREFIX) || !out.length) throw bad(field);
        (out.at(-1).refs ??= []).push(l.slice(REF_PREFIX.length));
      }
      report.decisions = out;
      continue;
    }
    if (items.some(l => !l.startsWith(prefix))) throw bad(field);
    report[field] = items.map(l => l.slice(prefix.length));
  }
  const valid = validateReport(report);
  const agent = fm.get('agent');
  if (fm.get('report_id') !== reportId(valid) || renderReportNote(valid, {agent}) !== text) throw bad('not canonical');
  return {report: valid, agent};
}

// Arguments for the existing vault_propose_note tool (create-only draft).
export function buildProposal(input, {agent, baseCommit}) {
  const report = validateReport(input);
  return {operation: 'create', target_path: `${PROPOSAL_ROOT}${reportSlug(report)}.md`, base_commit_sha: baseCommit,
    proposed_content: renderReportNote(report, {agent}), rationale: `Rapport ${report.project_id} / ${report.mission} (révision ${report.revision})`,
    idempotency_key: `rpt-${reportId(report)}`};
}

// Same facts as a structured relay event (validation reuses the frozen schema).
export const toRelayEvent = (report, agent) => validateRelayEvent({schema_version: 1, project_id: report.project_id,
  provenance: {agent, at: report.at, source_ref: report.source_ref},
  supersedes: report.schema_version === 2 ? report.supersedes.map(x => x.key + '@' + x.version) : report.supersedes,
  completed: report.completed, decisions: report.schema_version === 2 ? report.decisions.map(d => `[${d.key}] ${d.text}`) : report.decisions, next_actions: report.next_actions, blockers: report.blockers, references: report.references});
