# Utiliser NOMADE

## Créer le premier projet

Si le propriétaire a activé ce droit, demandez à l'assistant de dépôt de créer un projet. La création utilise `project_init` avec un identifiant stable, un nom, un objectif et le commit approuvé fourni par le lecteur. Donnez à l'assistant le même identifiant d'idempotence s'il doit réessayer le dépôt après une interruption.

Le propriétaire accorde ce droit dans `propose.projectInitIdentities` dans la configuration serveur et dans `project_creation` dans la politique du runner. Cette politique associe `agents` (les identités de dépôt autorisées) et `max_per_day` (le quota de créations par agent). Un droit de dépôt de rapport ne suffit pas.

Le lecteur découvre le nouveau projet et sa fiche lorsque la génération est publiée. Le projet seul ne donne accès à aucun nouveau droit de dépôt. En mode de consentement durable, l'ajout d'un projet étend le périmètre et demande une décision du propriétaire avant publication.

## Projets

Une installation neuve n'a **aucun projet utilisateur**. Seul ce guide est présent. Les projets apparaissent dans la carte des projets (N0), que les IA lisent une fois en début de conversation.

## Reprendre un projet

Demandez « On reprend le projet X » ou posez une question précise. NOMADE renvoie une reprise ciblée dans un budget de contexte annoncé :

- l'état, les décisions, les blocages et les prochaines actions ;
- les **sources** de chaque élément ;
- les **contradictions** et les **omissions** signalées explicitement.

Une décision contredite n'est jamais présentée comme certaine. Le budget est une **estimation** : le coût réel dépend du modèle.

Pour lire une source exacte, appeler `project_read_section` avec l'identifiant renvoyé, `offset` et le budget restant (indiquer `spent` pour un budget cumulé). Sur Home, le résultat direct est enveloppé dans `section` : le texte est dans `section.content`, avec chemin, lignes, SHA-256 et pagination. Les anciens clients peuvent demander `format: "flat"`. Un projet inconnu renvoie le statut 404 et le message `Unknown project` ; une enveloppe vide n'est pas une preuve de lecture.

## Déposer des avancées

Une IA autorisée au dépôt envoie un **rapport structuré** : état, décisions, blocages, prochaines actions, références (commits, PR).

- Le dépôt est chiffré, idempotent et limité par quotas.
- Il est appliqué en **création seule**, dans `01_Inbox/AI_Reports/<projet>/`. Une note existante n'est jamais modifiée.
- La publication suit votre politique. Un dépôt conforme est publié automatiquement. Un dépôt hors périmètre est mis en attente (`held`) jusqu'à votre décision.
- Un dépôt non publié n'est pas visible des autres IA.

Pour un agent disposant du droit de dépôt, utiliser en priorité `vault_submit_report` (si exposé dans le catalogue). Il reçoit deux chaînes : `base_commit_sha` (SHA approuvé de N0) et `report_json` (objet JSON sérialisé). Le serveur construit le Markdown canonique, l'identifiant du rapport, le chemin de proposition et la clé d'idempotence à partir du rapport et de l'identité OAuth authentifiée. Aucun hash ni nom de fichier n'est à calculer par l'IA.

Exemple fictif de contenu de `report_json` :

```json
{
  "schema_version": 2,
  "project_id": "atelier-demo",
  "mission": "recette",
  "revision": 1,
  "at": "2026-01-01T12:00:00Z",
  "source_ref": "Recette fictive",
  "summary": "Connecteur vérifié.",
  "completed": [
    "Carte reçue."
  ],
  "decisions": [
    {
      "key": "transport",
      "text": "MCP retenu."
    }
  ],
  "blockers": [],
  "next_actions": [
    "Vérifier la publication."
  ],
  "references": [],
  "supersedes": []
}
```

Champs obligatoires : `schema_version: 2`, `project_id` (identifiant exact de N0), `mission` (identifiant stable, 1–64 caractères ASCII alphanumériques, points, tirets ou underscores), `revision` (1–9999), `at` (UTC à la seconde), `source_ref` (1–300 caractères) et `summary` (1–500 caractères). Les listes sont facultatives, 50 éléments au plus ; chaque texte est sur une ligne, 500 caractères au plus. Chaque décision a une `key` stable (1–64 caractères, lettres minuscules ASCII, chiffres, points, tirets ou underscores), un `text` et jusqu'à cinq `refs` (chemin Markdown ou référence GitHub `organisation/depot@commit` / `organisation/depot#numero`). Une correction cible `supersedes: [{"key":"...","version":"identifiant du rapport précédent"}]` et porte une nouvelle décision de même clé. Maximum 20 remplacements ciblés. Un rapport reste une déclaration de l'agent.

Après une interruption, réessayer avec exactement le même rapport (date, mission, révision, contenu et base) : le serveur dérive la même clé. Pour un rapport ultérieur, créer une nouvelle révision. Le dépôt reste une proposition privée, soumis aux autorisations, quotas et à la politique du runner. Le mécanisme historique `vault_propose_note` reste disponible pour les clients capables de produire le Markdown canonique.

Après dépôt, conserver `proposal_id` et appeler `vault_get_proposal`. Un reçu `published` attesté prouve la publication. `receipt_attested: false` indique que le statut ne vient pas d'un reçu attesté de la génération servie ; `status_detail` distingue l'absence d'index de l'absence d'entrée. `owner_action: review_proposal` signifie qu'une proposition en état `held` nécessite une décision propriétaire. Aucun motif détaillé n'est inféré. Rafraîchir N0 et relire le projet pour vérifier sa disponibilité. Ne pas recréer un projet ou redéposer simplement parce que le reçu reste `draft`.

Les IA **déclarent** les informations. Les décisions métier restent les vôtres.

## Obsidian

Le coffre est un dépôt Git de fichiers Markdown. Vous pouvez l'ouvrir dans Obsidian. Le dossier `00_NOMADE/` contient la documentation officielle : n'y écrivez pas, car elle est restaurée à chaque mise à jour.
