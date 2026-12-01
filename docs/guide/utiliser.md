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

## Déposer des avancées

Une IA autorisée au dépôt envoie un **rapport structuré** : état, décisions, blocages, prochaines actions, références (commits, PR).

- Le dépôt est chiffré, idempotent et limité par quotas.
- Il est appliqué en **création seule**, dans `01_Inbox/AI_Reports/<projet>/`. Une note existante n'est jamais modifiée.
- La publication suit votre politique. Un dépôt conforme est publié automatiquement. Un dépôt hors périmètre est mis en attente (`held`) jusqu'à votre décision.
- Un dépôt non publié n'est pas visible des autres IA.

Les IA **déclarent** les informations. Les décisions métier restent les vôtres.

## Obsidian

Le coffre est un dépôt Git de fichiers Markdown. Vous pouvez l'ouvrir dans Obsidian. Le dossier `00_NOMADE/` contient la documentation officielle : n'y écrivez pas, car elle est restaurée à chaque mise à jour.
