# nomade-context

Prototype isolé du NOMADE Context Engine v0.2 (issue #13). Il propose un index incrémental de sections Markdown et des vues budgetées N1/N2/N3 avec provenance. Il est déterministe et sans dépendance. Il est également utilisé par la passerelle documentaire de NOMADE Home.

- `index.mjs` : API publique (`ContextEngine`, `ContextTools`, `FileIndexStore`, `fromSnapshotReader`…).
- `src/` : parseur, texte/tokens, moteur, persistance atomique, adaptateur MCP testable, schéma d'événements de relais (désactivé).
- `fixtures/generate.mjs` (v1) et `fixtures/prose.mjs` (v2, prose) : jeux de données 100 % fictifs et versionnés, avec les questions de reprise.
- `bench/run.mjs` : benchmark baseline (lecteur approuvé réel) contre moteur ; résultats bruts dans `bench/`.

Documentation : [Utiliser NOMADE](../../docs/guide/utiliser.md) · [English guide](../../docs/guide/en-use.md).

Sur Home, une lecture N3 directe renvoie par défaut `{section: {...}}` pour éviter l’ambiguïté du champ `content` au niveau racine avec certains adaptateurs MCP. Le texte est disponible dans `section.content`. `format: "flat"` conserve le format historique ; les déplacements, erreurs et sections imbriquées dans une reprise ne changent pas. Le budget cumulé inclut l’enveloppe.
