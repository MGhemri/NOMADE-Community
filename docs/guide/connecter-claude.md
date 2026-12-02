# Connecter Claude à NOMADE (plugin NOMADE Home)

Une seule connexion suffit : le connecteur est ajouté au **compte Claude**, puis Claude le retrouve partout (web, application de bureau, mobile, Cowork, Claude Code connecté avec ce compte). Vous gardez la même mémoire commune dans toutes les versions de Claude.

> **Périmètre V1.0** : le client Claude de NOMADE n'accepte que le retour `https://claude.ai/api/mcp/auth_callback`. Ajouter NOMADE uniquement par la ligne de commande de Claude Code (`claude mcp add`) ne peut donc pas s'authentifier avant la **V1.1** (callbacks loopback). Passez par le connecteur du compte, ci-dessous.

## Pas à pas (débutant)

1. Notez l'adresse de votre instance, par exemple `https://nomade.exemple.org`. Elle doit commencer par `https://`.
2. Sur claude.ai, ouvrez **Paramètres**, puis **Connecteurs**, puis **Ajouter un connecteur personnalisé**.
3. Saisissez les valeurs de la section « Expert » ci-dessous. Aucun secret client n'est demandé.
4. Claude ouvre la page d'autorisation de NOMADE. Identifiez-vous (passkey, ou secret propriétaire et code TOTP) et lisez ce que vous accordez : la **lecture** et le **dépôt** sont deux autorisations distinctes.
5. Dans une nouvelle conversation, demandez : « Quels sont mes projets dans NOMADE ? ».

## Avec le plugin NOMADE Home (Claude Code et Cowork)

```
/plugin marketplace add nomade-project/NOMADE-Community
/plugin install nomade-home@nomade
```

Puis `/nomade-home:connect` vérifie l'adresse et affiche les valeurs à saisir, `/nomade-home:status` contrôle la connexion et `/nomade-home:resume <projet>` reprend un projet. Le plugin applique aussi vos règles : carte des projets au début, reprise ciblée par projet, jamais toute la mémoire.

## Sans plugin (mobile, Projets)

Collez le bloc de [`plugins/nomade-home/INSTRUCTIONS.md`](../../plugins/nomade-home/INSTRUCTIONS.md) dans les instructions de votre Projet ou dans vos préférences.

## Expert

| Champ | Valeur |
|---|---|
| Nom | `NOMADE` |
| URL | `https://votre-hôte/vault/mcp` |
| ID client OAuth | `nomade-home-claude` (pas de secret client) |
| Retour | `https://claude.ai/api/mcp/auth_callback` |
| Scope lecture | `mcp:read` |

Vérification rapide de l'adresse : `node plugins/nomade-home/scripts/check-instance.mjs https://votre-hôte`.

En cas de problème, voir le [dépannage](depannage.md) et [Connecter une IA](connecter-une-ia.md).

## English

Add NOMADE **once to your Claude account** (Settings, Connectors, custom connector) and every Claude app shares the same memory. Use the values in the Expert table: URL `https://your-host/vault/mcp`, OAuth client ID `nomade-home-claude`, no client secret. Reading and depositing are separate grants. Adding the server only through the Claude Code command line cannot sign in before NOMADE V1.1. The optional plugin (`/plugin marketplace add nomade-project/NOMADE-Community`) adds `/nomade-home:connect`, `/nomade-home:status`, `/nomade-home:resume` and the memory-first behaviour; plain chats can paste `plugins/nomade-home/INSTRUCTIONS.md`.
