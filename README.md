<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/nomade-banner-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/nomade-banner.png">
  <img src="docs/assets/nomade-banner.png" alt="NOMADE — One memory. Anywhere." width="840">
</picture>

**Your memory. Your infrastructure. Any AI.**

Open-source · Self-hosted · Shared AI memory

[![Release](https://img.shields.io/github/v/release/nomade-project/NOMADE-Community?include_prereleases&sort=semver&style=flat-square&label=release)](https://github.com/nomade-project/NOMADE-Community/releases)
[![CI](https://github.com/nomade-project/NOMADE-Community/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/nomade-project/NOMADE-Community/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache%202.0-2563eb?style=flat-square)](LICENSE)
[![Self-hosted](https://img.shields.io/badge/self--hosted-yes-475569?style=flat-square)](#english)

[![Node.js 22 / 24](https://img.shields.io/badge/Node.js-22%20%7C%2024-339933?style=flat-square&logo=nodedotjs&logoColor=white)](package.json)
[![Linux x64 / ARM64](https://img.shields.io/badge/Linux-x64%20%7C%20ARM64-475569?style=flat-square&logo=linux&logoColor=white)](docs/guide/installation.md)
[![Markdown](https://img.shields.io/badge/memory-Markdown-475569?style=flat-square&logo=markdown&logoColor=white)](docs/guide/index.md)
[![MCP](https://img.shields.io/badge/protocol-MCP-475569?style=flat-square)](docs/guide/connecter-une-ia.md)

[![GitHub stars](https://img.shields.io/github/stars/nomade-project/NOMADE-Community?style=flat-square&label=stars)](https://github.com/nomade-project/NOMADE-Community/stargazers)
[![Downloads](https://img.shields.io/github/downloads/nomade-project/NOMADE-Community/total?style=flat-square)](https://github.com/nomade-project/NOMADE-Community/releases)

[**English**](#english) · [**Français**](#français) · [Installation](docs/guide/installation-automatique.md) · [Documentation](docs/guide/index.md) · [Releases](https://github.com/nomade-project/NOMADE-Community/releases) · [Contribute](CONTRIBUTING.md) · [Brand / Marque](TRADEMARK.md)

</div>

---

> **Release candidate · Version candidate**  
> The current published release is RC.1. `main` is a development branch. / La version publiée est RC.1. `main` est une branche de développement.

## English

NOMADE gives your AI assistants a **shared document-based memory**. It is self-hosted in an Obsidian-compatible Markdown vault. Each AI reads the same approved memory, resumes a project where another assistant left off, and submits its reports without copying and pasting between conversations.

- **Targeted retrieval**: a project map at the beginning of each conversation, followed by project-specific context retrieval (Context Engine), with cited sources.
- **Controlled submissions**: AI assistants submit reports. Nothing is written without the explicit consent of the installation owner.
- **Security by default**: OAuth 2.1 with PKCE, passkeys or TOTP, read-only access by default, an owner console protected by a passkey or a password with TOTP (private on your Tailscale network, or public through Tailscale Funnel if you choose), immediate revocation, and encrypted backups.
- **Your data stays with you**: no paid service is required, and no data is sent anywhere other than to the assistants you authorize.

### Integrations and roadmap

- **V1.0**: predefined OAuth 2.1 / MCP integrations for **ChatGPT**, **Claude**, and **Antigravity**.
- **V1.1 (roadmap)**: generic MCP clients, loopback callbacks (RFC 8252), and compatibility with AI models and agents running entirely locally without a cloud account.

### Getting started

For a dedicated fresh Debian or Raspberry Pi OS host, see the [experimental automatic installer](docs/guide/installation-automatique.md). The manual guide remains available. **The `main` branch is development code, not a new release.** The published RC.1 tag and its archive remain unchanged. The installer can open NOMADE through Tailscale Funnel so that no VPN client is needed on the browsing device (experimental, optional, reversible).

A fresh installation contains no user projects, only the system project **“NOMADE — Guide & Documentation”**. Your AI assistants can therefore help you install and use NOMADE from their first connection.

1. Read the [installation guide](docs/guide/installation.md) (in French): Linux x64 or ARM64, Node.js 22 or 24, and MariaDB.
2. Connect your first assistant: [Connecting an AI assistant](docs/guide/connecter-une-ia.md) (in French). Claude users: [Connecting Claude](docs/guide/connecter-claude.md), one connection for every Claude app.
3. Explore the rest of the [documentation](docs/guide/index.md) (in French).

### License

NOMADE is distributed under the [Apache-2.0 license](LICENSE). See also [NOTICE](NOTICE), [SECURITY.md](SECURITY.md) for reporting vulnerabilities, and [CONTRIBUTING.md](CONTRIBUTING.md) for contributing. See the [brand policy](TRADEMARK.md) for independent community naming and commercial branding. The software remains Apache-2.0, including commercial use under that license.

---

## Français

NOMADE donne à vos assistants IA une **mémoire documentaire commune**. Elle est hébergée chez vous, dans un coffre Markdown compatible Obsidian. Chaque IA lit la même mémoire approuvée, reprend un projet là où une autre l'a laissé et dépose ses rapports, sans copier-coller entre conversations.

- **Lecture ciblée** : carte des projets en début de conversation, puis reprise par projet (Context Engine) avec les sources citées.
- **Dépôt sous contrôle** : les IA déposent des rapports. Rien n'est écrit sans le consentement explicite du propriétaire de l'installation.
- **Sécurité par défaut** : OAuth 2.1 avec PKCE, passkeys ou TOTP, lecture seule par défaut, console propriétaire protégée par une passkey ou un mot de passe avec TOTP (privée sur votre réseau Tailscale, ou publique via Tailscale Funnel si vous le choisissez), révocation immédiate, sauvegardes chiffrées.
- **Vos données restent chez vous** : aucun service payant requis, aucune donnée envoyée ailleurs qu'aux assistants que vous autorisez.

### Intégrations et feuille de route

- **V1.0** : intégrations OAuth 2.1 / MCP prédéfinies pour **ChatGPT**, **Claude** et **Antigravity**.
- **V1.1 (feuille de route)** : clients MCP génériques, callbacks loopback (RFC 8252) et compatibilité avec les modèles et agents IA exécutés entièrement en local sans compte cloud.

### Démarrer

Sur une machine Debian ou Raspberry Pi OS vierge et dédiée, voir [l'installation automatique expérimentale](docs/guide/installation-automatique.md). Le guide manuel reste disponible. **La branche `main` contient du code en développement, pas une nouvelle release.** Le tag RC.1 et son archive restent inchangés. L'installateur peut ouvrir NOMADE via Tailscale Funnel pour qu'aucun client VPN ne soit nécessaire sur l'appareil qui navigue (expérimental, facultatif, réversible).

Une installation neuve ne contient aucun projet utilisateur, seulement le projet système **« NOMADE — Guide & Documentation »**. Vos IA peuvent donc vous aider à installer et utiliser NOMADE dès la première connexion.

1. Lisez [le guide d'installation](docs/guide/installation.md) : Linux x64 ou ARM64, Node.js 22 ou 24, MariaDB.
2. Connectez votre premier assistant : [Connecter une IA](docs/guide/connecter-une-ia.md). Utilisateurs de Claude : [Connecter Claude](docs/guide/connecter-claude.md), une connexion pour toutes les versions.
3. Le reste du guide se trouve dans [docs/guide/](docs/guide/index.md).

### Licence

NOMADE est distribué sous [licence Apache-2.0](LICENSE). Voir aussi [NOTICE](NOTICE), [SECURITY.md](SECURITY.md) pour signaler une vulnérabilité et [CONTRIBUTING.md](CONTRIBUTING.md) pour contribuer. La [politique de marque](TRADEMARK.md) encadre les noms des projets communautaires indépendants et l'utilisation commerciale de la marque. Le logiciel reste sous Apache-2.0, y compris pour les usages commerciaux permis par cette licence.
