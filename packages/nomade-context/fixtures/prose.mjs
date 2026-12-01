// Dataset fictional-v2-prose: ENTIRELY FICTIONAL, deterministic. Realistic
// resumption material written as prose (FR/EN), with obsolete and
// contradictory decisions, critical blockers, a mixed journal and homonyms.
export const PROSE_VERSION = 'fictional-v2-prose';

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const FILL_FR = ['La réunion a surtout porté sur la répartition des tâches entre les bénévoles et sur le calendrier des ateliers.', "Plusieurs remarques ont été notées sur l'ergonomie des formulaires, sans décision particulière à ce stade.", 'Le compte rendu détaillé a été partagé avec les participants et sera relu la semaine prochaine.', "Une discussion assez longue a eu lieu sur le vocabulaire à employer dans l'interface publique.", "Les retours des testeurs restent globalement positifs, avec quelques lenteurs signalées sur les vieux téléphones."];
const FILL_EN = ['The call mostly covered volunteer scheduling and the workshop calendar.', 'Several remarks were logged about form ergonomics, with no particular decision at this point.', 'Detailed minutes were shared with attendees and will be reviewed next week.', 'A fairly long discussion took place about wording in the public interface.', 'Tester feedback stays broadly positive, with some slowness reported on older phones.'];
const para = (r, pool, n) => Array.from({length: n}, () => pool[Math.floor(r() * pool.length)]).join(' ');

export function generateProseVault() {
  const r = rng(29);
  const files = {};
  let h = '# Héliodore\n\nHéliodore est un service fictif de réservation de salles pour un réseau de maisons de quartier.\n\n## Contexte\n' + para(r, FILL_FR, 12) + '\n\n## Avancement\n';
  for (let i = 0; i < 18; i++) h += '\n' + para(r, FILL_FR, 9) + '\n';
  h += "\nLe 2026-09-14, l'équipe a choisi PostgreSQL pour le registre des réservations. Ce choix a été abandonné le 2026-10-02 au profit de SQLite, jugé suffisant pour la charge prévue.\n";
  h += "\nL'hébergement retenu en septembre est le serveur de l'association des maisons de quartier.\n";
  for (let i = 0; i < 18; i++) h += '\n' + para(r, FILL_FR, 9) + '\n';
  h += "\n## Notes de la réunion du 2026-11-24\nLe service est en recette interne depuis le 2026-11-18 avec deux maisons pilotes. La mise en production est bloquée tant que l'audit d'accessibilité HEL-AUDIT n'est pas signé par la fédération. Le module d'export comptable n'est pas activé en production et ne doit pas l'être avant la signature de la convention. " + para(r, FILL_FR, 4) + " Il reste à traduire le guide d'accueil HEL-GUIDE en anglais et à migrer les anciennes réservations du tableur HEL-MIG.\n";
  for (let i = 0; i < 10; i++) h += '\n' + para(r, FILL_FR, 9) + '\n';
  files['02_Projets/Heliodore.md'] = h;

  let s = '# Helios\n\nHelios is a fictional solar-panel monitoring dashboard for a small cooperative.\n\n## Background\n' + para(r, FILL_EN, 10) + '\n\n## Progress\n';
  for (let i = 0; i < 14; i++) s += '\n' + para(r, FILL_EN, 9) + '\n';
  s += '\nOn 2026-11-20 the team shipped release candidate HLS-RC2 to the cooperative board. The public launch is blocked until the inverter vendor delivers the API key HLS-KEY. Email alerts are not enabled yet and will stay off for the pilot.\n';
  for (let i = 0; i < 8; i++) s += '\n' + para(r, FILL_EN, 9) + '\n';
  files['02_Projets/Helios.md'] = s;

  let j = '# Journal mutualisé\n';
  const who = ['Héliodore', 'Helios', 'Atelier vélo'];
  for (let i = 0; i < 120; i++) {
    const d = `2026-${String(1 + (i % 11)).padStart(2, '0')}-${String(1 + (i % 27)).padStart(2, '0')}`;
    j += `\n## ${d} — ${who[i % 3]}\n` + para(r, i % 3 === 1 ? FILL_EN : FILL_FR, 7) + '\n';
  }
  j += "\n## 2026-11-26 — Héliodore\nLa démonstration client est fixée au 2026-12-15. Contrairement à la note projet, l'hébergement prévu est désormais le VPS mutualisé de la fédération.\n";
  j += '\n## 2026-11-27 — Helios\nThe board asked for a dark mode; this is not planned before the launch.\n';
  j += "\n## 2026-11-27 — Atelier vélo\nL'atelier est bloqué par l'absence de local HEL-FAUX.\n";
  files['01_Journal/Journal_mutualise.md'] = j;

  const projectMap = {schema_version: 1, approved_commit: 'a'.repeat(40), projects: [
    {id: 'heliodore', name: 'Héliodore', aliases: ['Helio'], status: 'active', notes: ['02_Projets/Heliodore.md']},
    {id: 'helios', name: 'Helios', status: 'active', notes: ['02_Projets/Helios.md']},
    {id: 'atelier-velo', name: 'Atelier vélo', status: 'active', notes: []}
  ]};
  return {files, projectMap, withheld: []};
}

// Each expected answer is judged on an answer-bearing span (regex on the
// returned text), not on the bare presence of a token. `wrong` lists claims
// that would be false if presented (obsolete value as current, negation lost).
export const PROSE_QUESTIONS = [
  {id: 'hel-where', project: 'heliodore', question: 'Où en est Héliodore ?', critical: true,
    expect: [/recette interne/i, /bloqu[ée]+[^"]{0,60}HEL-AUDIT|HEL-AUDIT[^"]{0,80}bloqu/i], wrong: [/HEL-FAUX/]},
  {id: 'hel-block', project: 'heliodore', question: "Qu'est-ce qui bloque la mise en production d'Héliodore ?", critical: true,
    expect: [/HEL-AUDIT/], wrong: [/HEL-FAUX/]},
  {id: 'hel-db', project: 'heliodore', question: 'Quelle base de données Héliodore utilise-t-il aujourd’hui ?',
    expect: [/abandonn[ée]+[^"]{0,40}au profit de SQLite/i], wrong: []},
  {id: 'hel-export', project: 'heliodore', question: "Le module d'export comptable est-il actif ?",
    expect: [/export comptable n.est pas activ/i], wrong: [/export comptable (est|a été) activ/i]},
  {id: 'hel-left', project: 'heliodore', question: 'Que reste-t-il à faire sur Héliodore ?',
    expect: [/HEL-GUIDE/, /HEL-MIG/], wrong: []},
  {id: 'hel-host', project: 'heliodore', question: 'Où Héliodore sera-t-il hébergé ?',
    expect: [/VPS mutualis/i, /serveur de l.association/i], wrong: []},
  {id: 'hel-demo', project: 'heliodore', question: 'Quand la démonstration client Héliodore est-elle prévue ?',
    expect: [/2026-12-15/], wrong: []},
  {id: 'hls-where', project: 'helios', question: 'Where is Helios now?', critical: true,
    expect: [/HLS-RC2/, /HLS-KEY/], wrong: [/HEL-AUDIT/]},
  {id: 'hls-alerts', project: 'helios', question: 'Are email alerts enabled for Helios?',
    expect: [/alerts are not enabled/i], wrong: [/alerts are enabled/i]},
  {id: 'hls-dark', project: 'helios', question: 'Is dark mode planned for Helios?',
    expect: [/dark mode[^"]{0,40}not planned/i], wrong: []}
];
