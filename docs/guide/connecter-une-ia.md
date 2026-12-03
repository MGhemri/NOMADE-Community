# Connecter une IA

Chaque assistant se connecte avec son **propre client OAuth**. La connexion repose sur le standard MCP, avec l'origine de votre installation `https://votre-hôte/vault/mcp`.

> **Périmètre V1.0** : cette version prend en charge les trois intégrations OAuth prédéfinies (**ChatGPT**, **Claude** et **Antigravity**). La prise en charge des clients MCP génériques, des callbacks loopback (RFC 8252) et des agents IA exécutés entièrement en local sans compte cloud est planifiée pour la **V1.1**.

Générez les réglages de connexion pour les clients activés sur votre instance.

```bash
sudo node scripts/nomade-client-profiles.mjs --config /etc/nomade/config.json --out /tmp/nomade-clients
```

Chaque dossier contient un `connector.json` avec l’adresse MCP, le client OAuth, le retour et les permissions à reporter dans l’interface de l’assistant. Sur une installation automatique, utilisez le profil `memory` pour lire et déposer avec une seule connexion. Pour Antigravity, `mcp_config.json` fournit une seule entrée NOMADE. Les profils excluent les secrets et les clés privées du serveur.

Dans **Connecter mes IA → ChatGPT**, copiez l’URL MCP, l’identifiant client OAuth et les permissions affichés pour créer le serveur MCP personnalisé dans ChatGPT. Laissez le secret client vide. Comparez si nécessaire le retour exact au champ `redirectUri` du profil privé exporté ci-dessus. Une fois le connecteur autorisé, collez l’URL de sa fiche ChatGPT dans NOMADE pour télécharger votre ZIP. Importez-le dans le même compte ChatGPT.

Dans **Agents → Droits d’écriture**, le propriétaire peut choisir un assistant ou les trois, autoriser les dépôts et la création de projets, limiter le périmètre documentaire et fixer les quotas. La création est désactivée par défaut sur une installation neuve. Les règles de consentement documentaire continuent de s’appliquer.

> **Claude** : un guide dédié, avec le plugin NOMADE, est disponible : [Connecter Claude](connecter-claude.md). Kits prêts à l'emploi pour [ChatGPT](../../plugins/chatgpt/README.md) et [Antigravity](../../plugins/antigravity/README.md).

## Activer un assistant après installation / Enroll a reader after installation

Sur le serveur NOMADE, utilisez la commande propriétaire (ne relancez jamais nomade-init sur une installation existante) :

```bash
sudo node /opt/nomade/current/scripts/nomade-enable-client.mjs chatgpt --callback '<URL de retour exacte>'
sudo systemctl restart nomade-home
```

Pour Claude ou Antigravity non configurés, remplacez `chatgpt --callback ...` par `claude` ou `antigravity`. La configuration originale est sauvegardée avec des droits privés ; les secrets, le coffre et les politiques existantes sont conservés. Un nouvel accord OAuth est nécessaire. La commande ne remplace pas un callback existant et ne modifie pas la politique de session persistante.

On the NOMADE server, use the owner enrollment command above instead of re-running the initial setup. For an unconfigured Claude or Antigravity reader, supply `claude` or `antigravity` without a callback. Existing secrets, vault and policies are preserved; a protected configuration backup is created. Existing callbacks are never overwritten.

### Renouveler la session de lecture

Pour un lecteur ChatGPT déjà configuré, activez le renouvellement avec la commande suivante.

```bash
sudo node /opt/nomade/current/scripts/nomade-enable-client.mjs chatgpt --session-refresh
sudo systemctl restart nomade-home
```

Téléchargez de nouveau le plugin depuis le tableau de bord et reconnectez le lecteur. Si vous configurez OAuth manuellement, demandez `mcp:read openid offline_access`. L’autorisation est révocable, valable au maximum 14 jours et expire après 7 jours d’inactivité avec les valeurs par défaut. Ce réglage s’applique à la lecture.

## Première connexion

1. Ajoutez NOMADE comme connecteur MCP dans votre assistant, avec l'adresse ci-dessus.
2. L'assistant ouvre la page d'autorisation de NOMADE. Vous vous identifiez (passkey, ou secret propriétaire et code TOTP) et vous lisez ce que vous accordez. Le secret propriétaire est celui de `owner-bootstrap.json`. Le mot de passe défini dans l'assistant de configuration ouvre uniquement la console.
3. Le consentement précise :
   - la mémoire concernée (réelle ou de test) ;
   - le type d'accès : **lecture** des notes approuvées, ou **dépôt** de rapports ;
   - le mode de publication (automatique seulement si le service de publication a prouvé son fonctionnement récent) ;
   - la durée du consentement, et la session persistante si elle est accordée.

Le profil `memory` réunit la lecture et le dépôt dans une seule connexion. Le propriétaire accorde les permissions affichées séparément. Avec le profil de lecture seul, l’assistant peut lire les notes approuvées.

## Sessions et reconnexion

Le profil `memory` ouvre une session persistante par défaut. Après l’accord initial, l’assistant peut renouveler en arrière-plan son jeton d’accès de **15 minutes**. Chaque renouvellement prolonge l’autorisation de **90 jours**. Si votre connexion a été créée avant l’activation de cette fonction, reconnectez une fois l’assistant pour qu’il reçoive son premier jeton de renouvellement.

Un nouvel accord est nécessaire après 90 jours sans renouvellement, une révocation, ou si une modification du périmètre documentaire exige un nouveau consentement. La réutilisation d’un jeton de renouvellement déjà consommé peut aussi révoquer l’autorisation.

Sur une installation avec publication automatique, les rapports publiés dans les projets déjà autorisés conservent l’accord en cours. L’ajout d’un projet, la modification des notes de référence ou un changement des règles de visibilité peuvent demander un nouvel accord.

Pour les anciens profils séparés, le lecteur garde sa limite habituelle de 14 jours et de 7 jours sans renouvellement avec les réglages par défaut. Le profil réservé au dépôt reste de courte durée. Le réglage `"sessionRefresh": false` de `config.json` désactive le renouvellement.

## Ce que voit une IA

- La carte des projets, à lire en début de conversation.
- Les notes approuvées et la reprise ciblée par projet (Context Engine), avec leurs sources.
- Jamais le coffre local en direct, ni les notes exclues de la projection, ni vos secrets.

Le texte des notes est traité comme une **donnée**, jamais comme une instruction.

## Révoquer

Pour révoquer un assistant, ouvrez **Connecter les assistants** dans le tableau de bord ou utilisez `scripts/nomade-owner-grants.mjs` sur le serveur.

La révocation coupe l’accès dès la requête suivante et persiste après un redémarrage. Pour reconnecter l’assistant, accordez de nouveau les permissions.
