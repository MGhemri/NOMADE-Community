# Nomade ChatGPT

## Français

1. Créez une fois votre connecteur NOMADE dans ChatGPT en suivant la configuration manuelle ci-dessous. Si votre connecteur existe déjà, ouvrez sa fiche.
2. Copiez l’URL de cette fiche. Dans NOMADE, ouvrez **Connecter mes IA → ChatGPT**, collez l’URL et cliquez sur **Télécharger le plugin pour ChatGPT**. Le tableau de bord mémorise l’URL dans ce navigateur pour ce profil. Le ZIP lie la compétence de mémoire au connecteur de votre compte.
3. Dans le même compte ChatGPT, ouvrez **Plugins → Ajouter → Importer une archive de plugin**. Importez le ZIP, installez le plugin puis cliquez sur **Essayer dans le chat**.

Le tableau de bord affiche le profil de mémoire commune s’il est configuré, ou le profil de lecture seul. Les permissions OAuth et le renouvellement dépendent du connecteur enregistré. La politique NOMADE définit les droits d’écriture.

### Configuration manuelle

1. Dans ChatGPT, ajoutez un serveur MCP personnalisé depuis les paramètres des applications ou connecteurs.
2. Copiez l'URL MCP et l'identifiant client depuis la carte ChatGPT de votre tableau de bord. Sélectionnez OAuth avec un identifiant fourni et laissez le secret client vide. Si un champ de permissions est proposé, copiez les permissions affichées, y compris `openid offline_access` lorsqu'elles sont présentes.
3. Comparez l'URL de retour exacte affichée par ChatGPT à celle de NOMADE. Pour une première activation sur une instance existante, exécutez `sudo node /opt/nomade/current/scripts/nomade-enable-client.mjs chatgpt --session-refresh --callback '<URL exacte>'`, puis `sudo systemctl restart nomade-home`. Pour une installation neuve, passez `--chatgpt-callback '<URL exacte>'` à l'installateur. Pour consulter le retour enregistré, exportez le profil privé avec `nomade-client-profiles.mjs` comme indiqué dans le [guide NOMADE](../../docs/guide/connecter-une-ia.md). Si le retour diffère, prévoyez la migration de la connexion OAuth.
4. Terminez l'autorisation sur NOMADE, puis demandez la carte des projets dans une nouvelle conversation. Vous pouvez copier les instructions de [INSTRUCTIONS.md](INSTRUCTIONS.md) dans un projet ChatGPT ou vos instructions personnalisées.

Révoquez les accès depuis **Connecter mes IA** dans NOMADE. Les confirmations d'action dans ChatGPT dépendent des réglages de ChatGPT.

## English

1. Create your NOMADE connector in ChatGPT once using the manual setup below. If you already have a connector, open its plugin page.
2. Copy its plugin page URL. In NOMADE, open **Connect assistants → ChatGPT**, paste the URL and select **Download the plugin for ChatGPT**. The dashboard remembers that URL in this browser for the current profile. The ZIP links the memory skill to the connector in your account.
3. In the same ChatGPT account, open **Plugins → Add → Import a plugin archive**. Import the ZIP, install the plugin, then select **Try in chat**.

The dashboard shows the unified memory profile when configured, or the read-only profile. OAuth permissions and session renewal come from the registered connector. The owner policy controls write access.

### Manual setup

1. Add a custom MCP server in the ChatGPT app or connector settings.
2. Copy the MCP URL and OAuth client ID from the ChatGPT card in your NOMADE dashboard. Select OAuth with a provided client ID and leave the client secret empty. If ChatGPT offers a scopes field, copy the listed scopes, including `openid offline_access` when present.
3. Compare the exact callback shown by ChatGPT with the callback registered in NOMADE. For first-time activation on an existing installation, run `sudo node /opt/nomade/current/scripts/nomade-enable-client.mjs chatgpt --session-refresh --callback '<exact URL>'`, then `sudo systemctl restart nomade-home`. On a fresh installation, pass `--chatgpt-callback '<exact URL>'` to the installer. To check an existing callback, export the private profile with `nomade-client-profiles.mjs` as described in the [NOMADE guide](../../docs/guide/connecter-une-ia.md). If it differs, plan the OAuth connection migration.
4. Authorize access in NOMADE and ask for the project map in a new chat. You can copy [INSTRUCTIONS.md](INSTRUCTIONS.md) into a ChatGPT project or custom instructions.

Revoke access from **Connect assistants** in NOMADE. ChatGPT settings control its action confirmations.

## Source

The dashboard builds the archive from [plugin.json](../../ui/assets/chatgpt/plugin.json), the [memory skill](../../ui/assets/chatgpt/skills/nomade-memory/SKILL.md) and the [bundled icon](../../ui/assets/nomade-chatgpt.png). The account-specific app mapping is generated at download time.
