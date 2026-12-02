# NOMADE Home for Antigravity

Antigravity (IDE, 2.0 and CLI) shares one MCP configuration and one skills folder under `~/.gemini`. This kit adds NOMADE to both with one command.

## Français

1. Prérequis : le client Antigravity est activé sur votre instance (`--antigravity` à l'installation, voir `docs/guide/installation.md`).
2. Depuis ce dossier : `node scripts/install.mjs https://votre-hôte`.
3. Le script vérifie l'adresse, ajoute `nomade_read` à `~/.gemini/config/mcp_config.json` (sauvegarde `.bak` du fichier existant) et copie la skill `nomade-memory` dans `~/.gemini/skills/`.
4. Redémarrez Antigravity. À la première utilisation, connectez-vous sur la page d'autorisation NOMADE. Lecture et dépôt sont deux autorisations distinctes.

Aucun secret n'est demandé ni écrit. Le retour OAuth est `https://antigravity.google/oauth-callback`, l'ID client est `nomade-home-antigravity`.

## English

1. Prerequisite: the Antigravity client is enabled on your instance (`--antigravity` at install time).
2. From this folder: `node scripts/install.mjs https://your-host`.
3. The script verifies the address, adds `nomade_read` to `~/.gemini/config/mcp_config.json` (a `.bak` copy of an existing file is kept) and copies the `nomade-memory` skill to `~/.gemini/skills/`.
4. Restart Antigravity and sign in on the NOMADE consent page when asked.

## Manual / Expert

Copy `mcp_config.template.json` into `~/.gemini/config/mcp_config.json` (merge the `mcpServers` entry) and put `skills/nomade-memory/` in `~/.gemini/skills/`. Antigravity's docs and community reports disagree on skills locations between versions: check `/skills` in the CLI. Use `serverUrl`, not the older `httpUrl`.
