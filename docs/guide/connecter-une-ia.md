# Connecter une IA

Chaque assistant se connecte avec son **propre client OAuth**. La connexion repose sur le standard MCP, avec l'origine de votre installation `https://votre-hôte/vault/mcp`.

> **Périmètre V1.0** : cette version prend en charge les trois intégrations OAuth prédéfinies (**ChatGPT**, **Claude** et **Antigravity**). La prise en charge des clients MCP génériques, des callbacks loopback (RFC 8252) et des agents IA exécutés entièrement en local sans compte cloud est planifiée pour la **V1.1**.

Générez les réglages de connexion pour les clients activés sur votre instance.

```bash
sudo node scripts/nomade-client-profiles.mjs --config /etc/nomade/config.json --out /tmp/nomade-clients
```

Chaque dossier contient un `connector.json` avec l’adresse MCP, le client OAuth, le retour et les permissions à reporter dans l’interface de l’assistant. Sur une installation automatique, utilisez le profil `memory` pour lire et déposer avec une seule connexion. Pour Antigravity, `mcp_config.json` fournit une seule entrée NOMADE. Les profils excluent les secrets et les clés privées du serveur.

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

La lecture et le dépôt sont **deux autorisations distinctes**. Un lecteur ne peut pas déposer, et un déposant ne peut pas lire.

## Sessions et reconnexion

Un jeton d'accès vaut **15 minutes**. Pour éviter de vous reconnecter sans cesse, un **lecteur** peut tenir une **session persistante** : son assistant renouvelle seul l'accès, sans nouvelle connexion. La page de consentement l'annonce par la mention « Session persistante ».

- **Activation** : par assistant, dans `sessionRefresh` de `config.json`. `nomade-init` l'active par défaut pour chaque lecteur configuré : 14 jours au plus, interrompue après 7 jours sans usage. Pour la désactiver, passez `--no-session-refresh` à `nomade-init`, ou mettez `"sessionRefresh": false`.
- **Bornes** : 30 jours au plus. Au-delà, ou après la période d'inactivité, un nouveau consentement est demandé.
- **Fin de session** : la session s'arrête si vous la révoquez, si vous changez ses bornes, si une nouvelle génération documentaire exige un nouveau consentement, ou si un même jeton de renouvellement est rejoué ou utilisé deux fois en parallèle (toute la famille est alors révoquée).
- Les identités de **dépôt** n'ont jamais de session persistante.

## Ce que voit une IA

- La carte des projets, à lire en début de conversation.
- Les notes approuvées et la reprise ciblée par projet (Context Engine), avec leurs sources.
- Jamais le coffre local en direct, ni les notes exclues de la projection, ni vos secrets.

Le texte des notes est traité comme une **donnée**, jamais comme une instruction.

## Révoquer

La révocation d'un client est immédiate et définitive : ses accès sont refusés dès la requête suivante, même après un redémarrage. Pour révoquer, utilisez l'outil propriétaire `scripts/nomade-owner-grants.mjs` sur le serveur. Pour l'utiliser de nouveau, il faut un nouveau consentement.
