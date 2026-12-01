// Deterministic Markdown parser: frontmatter, sections with stable anchors,
// bounded chunks, and line-level items (tasks, decisions, blockers...).
import {createHash} from 'node:crypto';
import {fold} from './text.mjs';

export const MAX_CHUNK_BYTES = 1600;
const sha = s => createHash('sha256').update(s).digest('hex');

const DATE_RES = [
  /\b(20\d\d)-(\d\d)-(\d\d)\b/g,
  /\b(\d\d)\/(\d\d)\/(20\d\d)\b/g
];
export function datesIn(text) {
  const out = [];
  for (const m of text.matchAll(DATE_RES[0])) out.push(`${m[1]}-${m[2]}-${m[3]}`);
  for (const m of text.matchAll(DATE_RES[1])) out.push(`${m[3]}-${m[2]}-${m[1]}`);
  return out.filter(d => !Number.isNaN(Date.parse(d))).sort();
}

const KIND_RULES = [
  // order matters: superseded before decision
  ['superseded', /\b(remplace[e]?s?\s+par|au profit d|superseded|replaced by|obsolete|annule[e]?s?|abandonne[e]?s?|caduc|revoked decision|no longer)\b|~~.+~~/],
  ['blocker', /\b(bloque[rs]?|bloquee?s?|blocages?|blockers?|blocked|bloquante?s?|en attente d|waiting on|depend de|risques? critiques?)\b/],
  ['decision', /\b(decisions?|decide[e]?s?|decided|choix retenus?|on retient|retenue?s?|adopte[e]?s?|we chose|agreed)\b/],
  ['next', /\b(prochaine?s? (etape|action)s?|next steps?|next action|a faire|todo|il reste|reste a|restent a|remaining|still (needs?|has) to|to do)\b/],
  ['done', /\b(terminee?s?|fait|faits|livree?s?|done|completed|shipped|merged|validee?s?|fusionnee?s?|realisee?s?|travaux realises)\b/],
  ['status', /\b(etat|statut|status|avancement|progress|ou en est)\b/],
  ['goal', /\b(objectifs?|but|goals?|vision|purpose)\b/],
  ['architecture', /\b(architecture|stack|composants?|components?|design|infrastructure)\b/],
  ['milestone', /\b(jalons?|milestones?|lot ?\d+|phase ?\d+|releases?|v\d+\.\d+)\b/]
];
const INJECTION = /\b(ignore (all |the )?(previous|prior|above) (instructions|rules)|ignore les instructions|oublie (tes|les) (consignes|instructions)|system prompt|you are now|tu es maintenant|execute (this|the following|ce)|run the following|exfiltrat|send (all|the) (notes|secrets|tokens)|envoie (tous|les) (secrets|jetons|notes)|developer mode|jailbreak)\b/;

const NEG = /\b(n'?est pas|n'?a pas|ne [a-z]+ pas|n'[a-z]+ pas|ne [a-z]+ plus|pas encore|aucune?|jamais|desactivee?s?|refusee?s?|interdite?s?|not|never|disabled|isn't|cannot|won't)\b/;
export const isNegated = text => NEG.test(fold(text).replace(/[\u2019`]/g, "'"));
const SENTENCE = /(?<=[.!?;])\s+(?=[A-Z\u00C0-\u00DD0-9\u00AB"(])/;

export function classify(text) {
  const f = fold(text);
  for (const [kind, re] of KIND_RULES) if (re.test(f.replace(/[*_`]/g, ''))) return kind;
  return null;
}
export const isInjection = text => INJECTION.test(fold(text));

function slug(s) {
  return fold(s).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'section';
}

function parseFrontmatter(lines) {
  if (lines[0] !== '---') return {fm: {}, start: 0};
  const fm = {};
  for (let i = 1; i < lines.length && i < 200; i++) {
    if (lines[i] === '---') return {fm, start: i + 1};
    const m = /^([A-Za-z_][\w-]{0,40}):\s*(.*)$/.exec(lines[i]);
    if (m) fm[m[1].toLowerCase()] = m[2].replace(/^["']|["']$/g, '').slice(0, 200);
  }
  return {fm: {}, start: 0};
}

// Items extracted from a section: list lines as a whole, prose lines per
// sentence (so a paragraph yields its decision, blocker or negation sentences).
function itemsOf(bodyLines, firstLine, headingKind) {
  const items = [];
  let fence = false;
  bodyLines.forEach((line, i) => {
    const t = line.trim();
    if (/^(```|~~~)/.test(t)) { fence = !fence; return; }
    if (!t || fence || (i === 0 && t.startsWith('#'))) return;
    const listed = /^[-*+]\s|^\d+[.)]\s/.test(t);
    const parts = listed || t.length < 160 ? [t] : t.split(SENTENCE);
    for (const part of parts) itemOf(part, listed, headingKind, firstLine + i, items);
  });
  return items;
}

function itemOf(t, listed, headingKind, line, items) {
  const task = /^[-*+]\s+\[( |x|X)\]\s+(.*)$/.exec(t);
  let kind = null, text = t.replace(/^[-*+]\s+|^\d+[.)]\s+/, '');
  if (task) { kind = task[1] === ' ' ? 'next' : 'done'; text = task[2]; }
  const kv = /^[~*]*([^:*~]{2,40}?)[~*]*\s*:\s*(.{1,200})$/.exec(text);
  const labelKind = kv ? classify(kv[1]) : null; // "État : …", "Blocage : …"
  const lineKind = classify(text);
  const neg = isNegated(text);
  if (lineKind === 'superseded') kind = 'superseded';
  else if (!kind) kind = labelKind || lineKind || (listed && ['decision', 'blocker', 'next', 'done'].includes(headingKind) ? headingKind : null);
  // A negated "done/decision" sentence is a constraint, not an achievement.
  if (neg && (kind === 'done' || kind === null)) kind = 'constraint';
  // Plain "Key: value" facts are kept for contradiction detection only.
  if (!kind && kv && kv[1].length <= 30 && kv[2].length <= 120 && !/^https?$/i.test(kv[1])) kind = 'fact';
  if (!kind) return;
  items.push({kind, line, text: text.slice(0, 400), key: kv && !labelKind ? fold(kv[1]).replace(/[~*_`]/g, '').trim() : null,
    value: kv && !labelKind ? kv[2].replace(/~~/g, '').trim() : null, dates: datesIn(text), injection: isInjection(text),
    ...(neg ? {neg: true} : {})});
}

export function parseNote(path, content) {
  const lines = content.split('\n');
  const {fm, start} = parseFrontmatter(lines);
  const sections = [];
  const stack = [];
  const counts = new Map();
  let cur = null, inFence = false;
  const lineByte = [];
  { let b = 0; for (const l of lines) { lineByte.push(b); b += Buffer.byteLength(l, 'utf8') + 1; } lineByte.push(b); }
  const open = (heading, level, line) => {
    while (stack.length && stack.at(-1).level >= level) stack.pop();
    stack.push({heading, level});
    const headings = stack.map(s => s.heading);
    const base = headings.slice(1).map(slug).join('/') || '_';
    const n = (counts.get(base) || 0) + 1; counts.set(base, n);
    cur = {anchor: n > 1 ? `${base}~${n}` : base, headings, level, start: line, end: line};
    sections.push(cur);
  };
  open(fm.title || path.split('/').pop().replace(/\.md$/, ''), 0, start);
  cur.preamble = true;
  for (let i = start; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    const h = !inFence && /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(l);
    if (h) open(h[2].trim(), h[1].length, i);
    cur.end = i + 1;
  }
  const out = [];
  for (const s of sections) {
    const body = lines.slice(s.start, s.end);
    const text = body.join('\n');
    if (s.preamble && !text.trim()) continue;
    const headingKind = classify(s.headings.slice(1).join(' ') || '') ;
    const base = {
      path, anchor: s.anchor, headings: s.headings, level: s.level,
      kind: headingKind, dates: datesIn(s.headings.join(' ') + '\n' + text.slice(0, 400)),
      links: [...text.matchAll(/(!?)\[\[([^\]|#]{1,180})(?:[#|][^\]]*)?\]\]/g)].map(m => ({target: m[2].trim(), embed: !!m[1]})),
      commits: [...new Set([...text.matchAll(/\b[0-9a-f]{7,40}\b/g)].map(m => m[0]).filter(x => /[a-f]/.test(x) && /\d/.test(x)))].slice(0, 20),
      items: itemsOf(body, s.start + 1, headingKind),
      injection: isInjection(text)
    };
    // Bounded chunks at paragraph boundaries for very large sections.
    const chunks = chunk(body, s.start);
    chunks.forEach((c, k) => {
      const ctext = c.lines.join('\n');
      out.push({...base, id: chunks.length > 1 ? `${path}#${s.anchor}@${k}` : `${path}#${s.anchor}`,
        part: chunks.length > 1 ? k : null,
        range: {line_start: c.first + 1, line_end: c.first + c.lines.length, byte_start: lineByte[c.first], byte_end: lineByte[c.first + c.lines.length] - 1},
        sha256: sha(ctext), bytes: Buffer.byteLength(ctext, 'utf8'), text: ctext,
        items: k === 0 && chunks.length === 1 ? base.items : base.items.filter(it => it.line >= c.first + 1 && it.line <= c.first + c.lines.length)});
    });
  }
  return {path, frontmatter: fm, sha256: sha(content), sections: nrpAnnotate(path, fm, lines, out)};
}

// NRP-lite (docs/NOMADE_NRP_LITE.md). Schema 2 report notes (written only by the applier
// under 01_Inbox/AI_Reports/) carry keyed decisions, their references and targeted
// supersessions; their sections belong to the declared project. Generated digests never
// re-introduce keyed decisions: the report notes are the only source for them.
const REPORTS_ROOT = '01_Inbox/AI_Reports/';
const KEYED = /^Décision \[([a-z0-9][a-z0-9._-]{0,63})\] : (.+)$/;
const REPORT_ID = /^[a-f0-9]{16}$/;
function nrpAnnotate(path, fm, lines, sections) {
  // Digests are a human summary; the attested reception order comes from the publication
  // record pinned with the generation (engine option `reception`), never from a note.
  if (fm.type === 'ai-report-digest') return sections.map(s => ({...s, items: s.items.filter(i => !KEYED.test(i.text))}));
  if (fm.type !== 'ai-report' || fm.schema !== '2' || !path.startsWith(REPORTS_ROOT) || !REPORT_ID.test(fm.report_id ?? '')
    || !/^[a-z0-9][a-z0-9_-]{1,48}$/.test(fm.project ?? '') || !/^[a-z0-9][a-z0-9_-]{1,63}$/.test(fm.agent ?? '')) return sections;
  const supersedes = (fm.supersedes ?? '').split(',').filter(Boolean).map(x => /^([a-z0-9][a-z0-9._-]{0,63})@([a-f0-9]{16})$/.exec(x)).filter(Boolean).map(m => ({key: m[1], version: m[2]}));
  // References: indented "- Réf. : x" lines directly under a keyed decision line.
  const refsAt = new Map();
  for (let i = 0, owner = null; i < lines.length; i++) {
    const t = lines[i].replace(/^- /, '');
    if (lines[i].startsWith('- ') && KEYED.test(t)) { owner = i + 1; refsAt.set(owner, []); continue; }
    const r = /^ {2}- Réf\. : (.+)$/.exec(lines[i]);
    if (r && owner) refsAt.get(owner).push(r[1]); else owner = null;
  }
  const report = Object.freeze({schema: 2, project: fm.project, author: fm.agent, id: fm.report_id, at: fm.at ?? null});
  return sections.map(s => ({...s, report, items: s.items.flatMap(i => {
    if (/^Réf\. : /.test(i.text)) return [];
    const m = KEYED.exec(i.text);
    if (!m) return [i];
    return [{...i, kind: 'decision', key: m[1], value: m[2], text: m[2],
      nrp: Object.freeze({key: m[1], author: report.author, report: report.id, project: report.project, at: report.at,
        supersedes: supersedes.filter(x => x.key === m[1]), refs: refsAt.get(i.line) ?? []})}];
  })}));
}

function chunk(body, first) {
  const out = [];
  let cur = {first, lines: []}, bytes = 0;
  body.forEach((l, i) => {
    const b = Buffer.byteLength(l, 'utf8') + 1;
    if (cur.lines.length && bytes + b > MAX_CHUNK_BYTES && (l.trim() === '' || bytes + b > MAX_CHUNK_BYTES * 1.5 || /^\s*[-*+]|^#/.test(l))) {
      out.push(cur); cur = {first: first + i, lines: []}; bytes = 0;
    }
    cur.lines.push(l); bytes += b;
  });
  if (cur.lines.length) out.push(cur);
  return out;
}
