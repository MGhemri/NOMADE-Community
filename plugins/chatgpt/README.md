# Nomade ChatGPT

## Français

Dans votre tableau de bord NOMADE, ouvrez **Connecter mes IA → ChatGPT → Télécharger le plugin pour ChatGPT**. Le ZIP est disponible lorsque le profil ChatGPT est activé et qu'une URL MCP publique et une URL de retour OAuth sont configurées. Il contient le plugin, sa compétence de mémoire et les paramètres OAuth de votre instance. Le tableau de bord choisit le profil de mémoire commune s'il est configuré, ou le profil de lecture seul. Les droits d'écriture restent définis par votre politique NOMADE.

Dans ChatGPT sur le Web, utilisez l'option d'import d'un ZIP dans **Plugins** si votre espace de travail l'autorise. Installez le plugin, vérifiez que l'URL de retour affichée par ChatGPT correspond à celle enregistrée dans NOMADE, puis autorisez la connexion. Le fichier inclut les permissions de renouvellement si elles sont activées sur votre instance. Une ancienne connexion peut demander un nouveau consentement après activation du renouvellement.

### Configuration manuelle

1. Dans ChatGPT, ajoutez un serveur MCP personnalisé depuis les paramètres des applications ou connecteurs.
2. Copiez l'URL MCP et l'identifiant client depuis la carte ChatGPT de votre tableau de bord. Sélectionnez OAuth avec un identifiant fourni et laissez le secret client vide. Si un champ de permissions est proposé, copiez les permissions affichées, y compris `openid offline_access` lorsqu'elles sont présentes.
3. Comparez l'URL de retour exacte affichée par ChatGPT à celle de NOMADE. Pour une première activation sur une instance existante, exécutez `sudo node /opt/nomade/current/scripts/nomade-enable-client.mjs chatgpt --session-refresh --callback '<URL exacte>'`, puis `sudo systemctl restart nomade-home`. Pour une installation neuve, passez `--chatgpt-callback '<URL exacte>'` à l'installateur. Pour consulter le retour enregistré, exportez le profil privé avec `nomade-client-profiles.mjs` comme indiqué dans le [guide NOMADE](../../docs/guide/connecter-une-ia.md). Si le retour diffère, prévoyez la migration de la connexion OAuth.
4. Terminez l'autorisation sur NOMADE, puis demandez la carte des projets dans une nouvelle conversation. Vous pouvez copier les instructions de [INSTRUCTIONS.md](INSTRUCTIONS.md) dans un projet ChatGPT ou vos instructions personnalisées.

Révoquez les accès depuis **Connecter mes IA** dans NOMADE. Les confirmations d'action dans ChatGPT dépendent des réglages de ChatGPT.

## English

In your NOMADE dashboard, open **Connect assistants → ChatGPT → Download the plugin for ChatGPT**. The ZIP is available when the ChatGPT profile has a public MCP URL and a registered OAuth callback. It bundles the plugin, memory skill and OAuth settings for your instance. The dashboard chooses the unified memory profile when configured, or the read-only profile. The owner policy controls write permissions.

In ChatGPT on the web, import the ZIP from **Plugins** if your workspace supports it. Install the plugin, compare the callback shown by ChatGPT with the one registered in NOMADE, then authorize the connection. The ZIP requests session renewal scopes when configured. An existing connection may require fresh consent after enabling renewal.

### Manual setup

1. Add a custom MCP server in the ChatGPT app or connector settings.
2. Copy the MCP URL and OAuth client ID from the ChatGPT card in your NOMADE dashboard. Select OAuth with a provided client ID and leave the client secret empty. If ChatGPT offers a scopes field, copy the listed scopes, including `openid offline_access` when present.
3. Compare the exact callback shown by ChatGPT with the callback registered in NOMADE. For first-time activation on an existing installation, run `sudo node /opt/nomade/current/scripts/nomade-enable-client.mjs chatgpt --session-refresh --callback '<exact URL>'`, then `sudo systemctl restart nomade-home`. On a fresh installation, pass `--chatgpt-callback '<exact URL>'` to the installer. To check an existing callback, export the private profile with `nomade-client-profiles.mjs` as described in the [NOMADE guide](../../docs/guide/connecter-une-ia.md). If it differs, plan the OAuth connection migration.
4. Authorize access in NOMADE and ask for the project map in a new chat. You can copy [INSTRUCTIONS.md](INSTRUCTIONS.md) into a ChatGPT project or custom instructions.

Revoke access from **Connect assistants** in NOMADE. ChatGPT settings control its action confirmations.

## Source

The dashboard builds the archive from [plugin.json](../../ui/assets/chatgpt/plugin.json), [connector.template.json](../../ui/assets/chatgpt/connector.template.json), the [memory skill](../../ui/assets/chatgpt/skills/nomade-memory/SKILL.md) and the [bundled icon](../../ui/assets/nomade-chatgpt.png). The public MCP template leaves instance settings empty. Use the dashboard to obtain an importable ZIP.
