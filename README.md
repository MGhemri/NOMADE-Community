# NOMADE

**Your memory. Your infrastructure. Any AI.**

NOMADE donne à vos assistants IA une **mémoire documentaire commune**. Elle est hébergée chez vous, dans un coffre Markdown compatible Obsidian. Chaque IA lit la même mémoire approuvée, reprend un projet là où une autre l'a laissé et dépose ses rapports, sans copier-coller entre conversations.

- **Lecture ciblée** : carte des projets en début de conversation, puis reprise par projet (Context Engine) avec les sources citées.
- **Dépôt sous contrôle** : les IA déposent des rapports. Rien n'est écrit sans le consentement explicite du propriétaire de l'installation.
- **Sécurité par défaut** : OAuth 2.1 avec PKCE, passkeys ou TOTP, lecture seule par défaut, console d'administration privée, révocation immédiate, sauvegardes chiffrées.
- **Vos données restent chez vous** : aucun service payant requis, aucune donnée envoyée ailleurs qu'aux assistants que vous autorisez.

## Intégrations et feuille de route

- **V1.0** : intégrations OAuth 2.1 / MCP prédéfinies pour **ChatGPT**, **Claude** et **Antigravity**.
- **V1.1 (feuille de route)** : clients MCP génériques, callbacks loopback (RFC 8252) et compatibilité avec les modèles et agents IA exécutés entièrement en local sans compte cloud.

## Démarrer

Une installation neuve ne contient aucun projet utilisateur, seulement le projet système **« NOMADE — Guide & Documentation »**. Vos IA peuvent donc vous aider à installer et utiliser NOMADE dès la première connexion.

1. Lisez [le guide d'installation](docs/guide/installation.md) : Linux x64 ou ARM64, Node.js 22 ou 24, MariaDB.
2. Connectez votre premier assistant : [Connecter une IA](docs/guide/connecter-une-ia.md).
3. Le reste du guide se trouve dans [docs/guide/](docs/guide/index.md).

## Licence

NOMADE est distribué sous [licence Apache-2.0](LICENSE). Voir aussi [NOTICE](NOTICE), [SECURITY.md](SECURITY.md) pour signaler une vulnérabilité et [CONTRIBUTING.md](CONTRIBUTING.md) pour contribuer.
