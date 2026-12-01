// Reproducible benchmark v3 (v2 + real makeServer wrapper, two framings,
// generic resume questions, evidence metrics). Baselines use the real ApprovedVaultReader (in-memory transport) +
// ApprovedVaultMemory (substring search, 16 KiB pages). The engine strategies
// never see expected answers: retrieval decisions use only the question text.
// Scoring is on answer-bearing spans (regex), plus false claims.
// Usage: node packages/nomade-context/bench/run.mjs [--json out.json]
import {createHash} from 'node:crypto';
import {readFile, mkdtemp, stat, writeFile} from 'node:fs/promises';
import {tmpdir, arch, platform, cpus} from 'node:os';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {MemoryVaultReader as MemoryReader} from '../fixtures/memory-reader.mjs';
import {ApprovedVaultMemory} from '../../../src/approved-vault-memory.mjs';
import {ContextEngine, ContextTools, ENGINE_VERSION, FileIndexStore, memorySource, mcpSize} from '../index.mjs';
import {generateVault, QUESTIONS, DATASET_VERSION} from '../fixtures/generate.mjs';
import {generateProseVault, PROSE_QUESTIONS, PROSE_VERSION} from '../fixtures/prose.mjs';
import {terms} from '../src/text.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '../../..');
const sha = s => createHash('sha256').update(s).digest('hex');
// FRAMING: project_* tools; VAULT_FRAMING: historical tools (N0, baselines).
// 'integration' = the candidate: historical tools unchanged (makeServer),
// project_* text-only (server-side per-tool serialization).
let FRAMING = 'makeServer', VAULT_FRAMING = 'makeServer', CONFIG = 'makeServer';
const tok = o => mcpSize(o, VAULT_FRAMING);
const ctok = o => mcpSize(o, FRAMING);
const actor = {id: 'bench-reader', scopes: ['read']};
const esc = s => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
const GENERIC = new Set(terms('ou en est projet que reste il faire fait quoi quel quelle etat where what left done project this is now are for'));


const keywords = q => [...new Set(q.split(/[^\p{L}\p{N}-]+/u).filter(w => w.length >= 5 && !GENERIC.has(terms(w)[0] ?? '')))].sort((a, b) => b.length - a.length).slice(0, 3);

// Baseline A: project-name search, read every matching note fully.
// Baseline B (optimized): question keywords; per note, read pages until one
// contains a keyword (max 2 pages without a hit); project notes first, max 4 notes.
async function baseline(memory, q, project, optimized) {
  let calls = 0, tokens = 0, text = '';
  const call = async (name, args) => { calls++; const r = await memory.call(actor, name, args); tokens += tok(r); text += JSON.stringify(r); return r; };
  await call('vault_bootstrap_memory', {mode: 'project_map'});
  const kws = optimized ? keywords(q.question) : [project.name];
  const paths = [...project.notes];
  for (const term of kws) {
    let cursor = 0;
    do { const r = await call('vault_search', {query: term, ...(cursor ? {cursor} : {})}); for (const m of r.matches) if (!paths.includes(m.path)) paths.push(m.path); cursor = r.next_cursor; } while (cursor !== null);
  }
  for (const path of optimized ? paths.slice(0, 4) : paths) {
    let offset = 0, misses = 0;
    do {
      const r = await call('vault_read_note', {path, ...(offset ? {offset} : {})});
      offset = r.note.next_offset;
      if (optimized) { if (kws.some(k => r.note.content.toLowerCase().includes(k.toLowerCase()))) break; if (++misses >= 2) break; }
    } while (offset !== null);
  }
  return {calls, tokens, text};
}

async function engineN1(engine, mapTokens, q, visible, budget) {
  const r = engine.getContext({projectId: q.project, visible, budget});
  return {calls: 2, tokens: mapTokens + ctok(r), text: JSON.stringify(r)};
}
// The whole project_resume result, as ContextTools returns it, framed once.
async function engineResume(tools, mapTokens, q, budget) {
  const r = await tools.call(actor, 'project_resume', {project_id: q.project, question: q.question, budget, spent: mapTokens});
  const size = ctok(r);
  if (size !== r.tokens.response) throw Error(`reported ${r.tokens.response} != measured ${size}`);
  if (mapTokens + size > budget) throw Error(`resume over budget: ${mapTokens + size} > ${budget}`);
  return {calls: 2, tokens: mapTokens + size, text: JSON.stringify(r), coverage: r.coverage.level};
}

// Owner target: 1500 normally, extend to 3000 only when coverage is not full.
// The retry receives N0 + the first answer as `spent` and the same total cap of
// 3000: the cumulative cost of both calls stays within 3000 (engineResume asserts it).
async function engineAdaptive(tools, mapTokens, q) {
  const a = await engineResume(tools, mapTokens, q, 1500);
  if (a.coverage === 'full') return {...a, escalated: 0};
  const b = await engineResume(tools, a.tokens, q, 3000);
  return {calls: 3, tokens: b.tokens, text: a.text + b.text, coverage: b.coverage, escalated: 1};
}

function score(q, run) {
  const hit = q.expect.filter(re => re.test(run.text)).length;
  const wrong = (q.wrong ?? []).filter(re => re.test(run.text)).length;
  // evidence_complete: every answer-bearing span present and no contradictory
  // span present in what the agent received. NOT agent answer accuracy.
  return {evidence_complete: hit === q.expect.length && wrong === 0 ? 1 : 0, span_recall: hit / q.expect.length, false_claims: wrong,
    critical_ok: q.critical ? (q.expect.every(re => re.test(run.text)) ? 1 : 0) : null,
    source_cited: q.source ? (run.text.includes(q.source) ? 1 : 0) : null};
}

const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]; };
const r2 = x => Math.round(x * 100) / 100;
const mean = xs => xs.length ? r2(xs.reduce((a, b) => a + b, 0) / xs.length) : null;

async function suite(name, files, projectMap, questions, visible) {
  const served = Object.fromEntries(Object.entries(files).filter(([p]) => visible(p)));
  const commit = 'c'.repeat(40);
  const memory = new ApprovedVaultMemory(new MemoryReader(served, commit), {projectMap: {...projectMap, approved_commit: commit}, readerIds: [actor.id]});
  const mapTokens = tok(await memory.call(actor, 'vault_bootstrap_memory', {mode: 'project_map'}));
  const dir = await mkdtemp(join(tmpdir(), 'nomade-bench-'));
  const file = join(dir, 'index.json');
  const source = memorySource(served, commit);
  const engine = new ContextEngine({source, projectMap, store: new FileIndexStore(file), scope: name, framing: FRAMING});
  const tools = new ContextTools(engine, {authorize: () => visible});
  const rss0 = process.memoryUsage().rss;
  let t = performance.now();
  const build = await engine.refresh();
  const buildMs = performance.now() - t;
  const rss1 = process.memoryUsage().rss;
  const indexBytes = (await stat(file)).size;

  const strategies = {
    'baseline-full': q => baseline(memory, q, projectMap.projects.find(p => p.id === q.project), false),
    'baseline-optimized': q => baseline(memory, q, projectMap.projects.find(p => p.id === q.project), true),
    'N1@1200': q => engineN1(engine, mapTokens, q, visible, 1200),
    'resume@1500': q => engineResume(tools, mapTokens, q, 1500),
    'resume@3000': q => engineResume(tools, mapTokens, q, 3000),
    'adaptive 1500→3000': q => engineAdaptive(tools, mapTokens, q)
  };
  const rows = [];
  for (const q of questions) {
    const row = {q: q.id, generic: !!q.generic};
    for (const [k, f] of Object.entries(strategies)) { const run = await f(q); row[k] = {calls: run.calls, tokens: run.tokens, ...(run.escalated !== undefined ? {escalated: run.escalated} : {}), ...(run.coverage ? {coverage: run.coverage} : {}), ...score(q, run)}; }
    rows.push(row);
  }
  const lat = {N1: [], search: [], resume: []};
  for (let i = 0; i < (CONFIG === 'makeServer' ? 20 : 0); i++) for (const q of questions) {
    let s = performance.now(); engine.getContext({projectId: q.project, visible, budget: 1200}); lat.N1.push(performance.now() - s);
    s = performance.now(); engine.searchSections({projectId: q.project, query: q.question, visible, budget: 600}); lat.search.push(performance.now() - s);
    s = performance.now(); await engine.resume({projectId: q.project, question: q.question, visible, budget: 1500}); lat.resume.push(performance.now() - s);
  }
  // Incremental update: one section changes in the biggest note.
  const big = Object.keys(served).sort((a, b) => served[b].length - served[a].length)[0];
  const since = engine.state.revision;
  source.files.set(big, served[big].replace(/\n## ([^\n]+)\n/, '\n## $1\n- Blocage : nouveau blocage de recette BENCH-NEW\n'));
  source.revision = 'd'.repeat(40);
  t = performance.now();
  const up = await engine.refresh();
  const updateMs = performance.now() - t;
  const owner = projectMap.projects.find(p => p.notes.includes(big)) ?? projectMap.projects[0];
  const changes = engine.getChanges({projectId: owner.id, visible, since, budget: 800});
  let reread = 0, off = 0;
  const reader2 = new MemoryReader({...served, [big]: source.files.get(big)}, commit);
  do { const r = await reader2.read(big, off); reread += tok(r); off = r.note.next_offset; } while (off !== null);

  const aggregate = sel => Object.fromEntries(Object.keys(strategies).map(k => {
    const xs = rows.filter(sel).map(r => r[k]);
    if (!xs.length) return [k, null];
    const crit = xs.map(x => x.critical_ok).filter(x => x !== null);
    return [k, {evidence_complete: mean(xs.map(x => x.evidence_complete)), span_recall: mean(xs.map(x => x.span_recall)), false_claims: xs.reduce((a, x) => a + x.false_claims, 0),
      critical_ok: crit.length ? mean(crit) : null, tokens_p50: pct(xs.map(x => x.tokens), 0.5), tokens_p95: pct(xs.map(x => x.tokens), 0.95),
      tokens_max: Math.max(...xs.map(x => x.tokens)), calls_mean: mean(xs.map(x => x.calls)),
      ...(xs[0].escalated !== undefined ? {escalation_rate: mean(xs.map(x => x.escalated))} : {}),
      ...(xs[0].coverage ? {coverage_flagged_on_failures: `${xs.filter(x => !x.evidence_complete && x.coverage !== 'full').length}/${xs.filter(x => !x.evidence_complete).length}`,
        full_claimed_while_incomplete: xs.filter(x => !x.evidence_complete && x.coverage === 'full').length} : {})}];
  }));
  const failures = rows.flatMap(r => Object.keys(strategies).filter(k => (k.startsWith('resume') || k.startsWith('adaptive')) && !r[k].evidence_complete).map(k => ({q: r.q, strategy: k, span_recall: r[k].span_recall, coverage: r[k].coverage})));
  return {suite: name, framing: CONFIG, notes: Object.keys(served).length, source_bytes: Object.values(served).reduce((a, t) => a + Buffer.byteLength(t), 0),
    sections: engine.stats().sections, project_map_tokens: mapTokens,
    index: {build_ms: r2(buildMs), parsed: build.stats.parsed, index_file_bytes: indexBytes, rss_delta_mb: r2((rss1 - rss0) / 2 ** 20)},
    latency_ms: Object.fromEntries(Object.entries(lat).map(([k, v]) => [k, {p50: r2(pct(v, 0.5)), p95: r2(pct(v, 0.95))}])),
    update: {ms: r2(updateMs), parsed: up.stats.parsed, reused: up.stats.reused, changes_tokens: ctok(changes), changes_found_new_blocker: JSON.stringify(changes).includes('BENCH-NEW'), baseline_reread_tokens: reread},
    aggregate: aggregate(() => true), aggregate_specific: aggregate(r => !r.generic), aggregate_generic: aggregate(r => r.generic), resume_failures: failures, rows};
}

// v1 questions converted to span scoring (exact tokens are unique fixture codes).
const v1 = QUESTIONS.map(q => ({id: q.id, project: q.project, question: `${q.ask} ${q.query}`, critical: q.critical.length > 0,
  expect: [...q.facts, ...q.critical].map(esc), wrong: (q.forbid ?? []).map(esc)}));

async function nomadeCase() {
  const paths = ['docs/NOMADE_HOME_CANDIDATE.md', 'docs/NOMADE_HOME_DOCUMENTARY.md', 'packages/nomade-sync/README.md', 'docs/phase5-project-map-bootstrap.md'];
  const files = {};
  for (const p of paths) files[p.replace(/^packages\//, 'docs/')] = await readFile(join(repo, p), 'utf8');
  const projectMap = {schema_version: 1, approved_commit: 'c'.repeat(40), projects: [{id: 'nomade', name: 'NOMADE', aliases: ['NOMADE Home'], status: 'active', notes: Object.keys(files)}]};
  const questions = [
    {id: 'nomade-refresh', project: 'nomade', question: 'le renouvellement public est-il actif ?', expect: [/renouvellement public d[ée]sactiv/i]},
    {id: 'nomade-node', project: 'nomade', question: 'quelle version de Node sur le Pi ?', expect: [/Node 24\.22\.3/]},
    {id: 'nomade-consent', project: 'nomade', question: 'quel consentement OAuth à la bascule ?', expect: [/Mémoire documentaire réelle/]},
    {id: 'nomade-sync-left', project: 'nomade', question: 'que reste-t-il à réaliser pour Sync ?', expect: [/import de versions/]},
    {id: 'nomade-map', project: 'nomade', question: 'quelles limites pour la carte des projets ?', expect: [/8 192/, /50/]},
    // generic resume: the agent does not know the vocabulary of the answer
    {id: 'nomade-g-resume', generic: true, project: 'nomade', question: 'On reprend NOMADE', expect: [/renouvellement[^"]{0,40}d[ée]sactiv/i, /reste à réaliser/i]},
    {id: 'nomade-g-state', generic: true, project: 'nomade', question: 'Quel est l’état de NOMADE ?', expect: [/D[ée]monstration fictive|Candidat OAuth pour revue/i]},
    {id: 'nomade-g-block', generic: true, project: 'nomade', question: 'Qu’est-ce qui bloque NOMADE ?', expect: [/d[ée]cision de s[ée]curit[ée]/i]}
  ];
  return suite('nomade-repo-docs', files, projectMap, questions, () => true);
}

const PROSE_GENERIC = [
  {id: 'hel-g-resume', generic: true, project: 'heliodore', question: 'On reprend Héliodore', expect: [/recette interne/i, /HEL-AUDIT/], wrong: [/HEL-FAUX/]},
  {id: 'hel-g-decision', generic: true, project: 'heliodore', question: 'Quelle est la dernière décision sur Héliodore ?', expect: [/au profit de SQLite/i]},
  {id: 'hel-g-left', generic: true, project: 'heliodore', question: 'Où en est-on et que reste-t-il ?', expect: [/recette interne/i, /HEL-GUIDE|HEL-MIG/]},
  {id: 'hls-g-resume', generic: true, project: 'helios', question: "Let's pick up Helios", expect: [/HLS-RC2/, /HLS-KEY/], wrong: [/HEL-AUDIT/]}
];

const {files, projectMap, withheld} = generateVault();
const prose = generateProseVault();
const suites = [];
for (const [config, vault, ctx] of [['makeServer', 'makeServer', 'makeServer'], ['text-only', 'text-only', 'text-only'], ['integration', 'makeServer', 'text-only']]) {
  CONFIG = config; VAULT_FRAMING = vault; FRAMING = ctx;
  suites.push(await suite('fictional-v1', files, projectMap, v1, p => !withheld.includes(p)),
    await suite(PROSE_VERSION, prose.files, prose.projectMap, [...PROSE_QUESTIONS, ...PROSE_GENERIC], () => true),
    await nomadeCase());
}
const results = {
  datasets: [DATASET_VERSION, PROSE_VERSION + '+generic', 'nomade-repo-docs@189f2e0+generic'], engine: ENGINE_VERSION, bench: 4,
  platform: {node: process.version, os: platform(), arch: arch(), cpu: cpus()[0]?.model ?? 'unknown', note: 'developer cloud container, not a Pi 4 measurement'},
  token_method: 'heuristic max(chars/4, bytes/3.5, words*1.6) on the JSON-RPC result as sent. makeServer = src/server.mjs framing (text + structuredContent, the value is sent twice); text-only = content text alone. integration = N0 and baselines in makeServer framing (unchanged historical tools), project_* text-only (candidate per-tool serialization). resume = whole ContextTools result framed once + N0. Estimate, not a proprietary tokenizer count',
  metric_note: 'evidence_complete = every answer-bearing span present and no contradictory span in what the agent received. It is NOT agent answer accuracy: a baseline that also carries a contradictory span may still be answered correctly by a careful agent.',
  suites
};
const out = process.argv.indexOf('--json');
if (out > 0) await writeFile(process.argv[out + 1], JSON.stringify(results, (k, v) => (v instanceof RegExp ? String(v) : v), 1) + '\n');
for (const s of results.suites) {
  console.log(`\n## ${s.suite} [${s.framing}]: ${s.notes} notes, ${s.source_bytes} B, ${s.sections} sections, N0 ${s.project_map_tokens} tok`);
  console.log('| strategy | evidence complete (all / specific / generic) | span recall | false claims | tokens p50 | p95 | max | full claimed while incomplete |');
  console.log('|---|---|---|---|---|---|---|---|');
  for (const [k, a] of Object.entries(s.aggregate)) console.log(`| ${k} | ${a.evidence_complete} / ${s.aggregate_specific[k]?.evidence_complete ?? '-'} / ${s.aggregate_generic[k]?.evidence_complete ?? '-'} | ${a.span_recall} | ${a.false_claims} | ${a.tokens_p50} | ${a.tokens_p95} | ${a.tokens_max} | ${a.full_claimed_while_incomplete ?? '-'} |`);
  console.log('resume failures', JSON.stringify(s.resume_failures));
  if (s.framing === 'makeServer') console.log('index', JSON.stringify(s.index), 'latency', JSON.stringify(s.latency_ms), 'update', JSON.stringify(s.update));
}
