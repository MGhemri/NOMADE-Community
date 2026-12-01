# nomade-context

Prototype isolé du NOMADE Context Engine v0.2 (issue #13). Il propose un index incrémental de sections Markdown et des vues budgetées N1/N2/N3 avec provenance. Il est déterministe et sans dépendance. Il n'est branché à aucun service.

- `index.mjs` : API publique (`ContextEngine`, `ContextTools`, `FileIndexStore`, `fromSnapshotReader`…).
- `src/` : parseur, texte/tokens, moteur, persistance atomique, adaptateur MCP testable, schéma d'événements de relais (désactivé).
- `fixtures/generate.mjs` (v1) et `fixtures/prose.mjs` (v2, prose) : jeux de données 100 % fictifs et versionnés, avec les questions de reprise.
- `bench/run.mjs` : benchmark baseline (lecteur approuvé réel) contre moteur ; résultats bruts dans `bench/`.

Documentation : [`docs/NOMADE_CONTEXT_ENGINE.md`](../../docs/NOMADE_CONTEXT_ENGINE.md).
