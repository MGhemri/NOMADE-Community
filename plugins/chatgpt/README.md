# Nomade ChatGPT

Connect ChatGPT to NOMADE using the ZIP from your instance or the custom MCP setup in ChatGPT.

The public template leaves the server URL empty. In your private NOMADE dashboard, open **Connect assistants → ChatGPT → Download the plugin for ChatGPT**. Import the archive in ChatGPT and complete OAuth authorization. Manual setup through **Add custom MCP server** is also available using the values shown in the dashboard.

Le modèle public ne contient aucune adresse d’instance. Dans votre console NOMADE, ouvrez **Connecter mes IA → ChatGPT → Télécharger Le plugin pour ChatGPT**. Importez l’archive dans ChatGPT, puis validez le consentement OAuth. Les paramètres affichés permettent aussi de créer le serveur MCP manuellement.

The dashboard exports the unified memory profile when available. Its OAuth grant can cover approved reads and report submissions, subject to owner policy. Instances that configure only a reader export a read-only profile. For persistent sessions, the ZIP requests the renewal scopes in addition to the tool scopes.

If ChatGPT opens NOMADE's login page, it is asking for an OAuth connection. A confirmation shown inside the chat can instead be an action approval. The NOMADE dashboard controls and revokes server access. ChatGPT controls confirmations for the connected app.

Une connexion existante qui précède le renouvellement demande un nouveau consentement une fois. À la demande d’un rapport, vérifiez le reçu avant de relancer un dépôt. Les confirmations d’action dans ChatGPT se règlent dans l’application. Révoquez l’accès depuis **Connecter mes IA** sur NOMADE.

## Français

1. Vérifiez l'adresse : `node scripts/check-instance.mjs --client chatgpt https://votre-hôte`.
2. Sur ChatGPT (web), ouvrez **Plugins**, puis le bouton **+**, puis **Ajouter un serveur MCP personnalisé**.
3. Nom `Nomade ChatGPT`, URL `https://votre-hôte/vault/mcp`, authentification **OAuth** avec identifiants statiques : ID client `nomade-home-chatgpt`, pas de secret client. Copiez la description de `connector.template.json`.
4. ChatGPT affiche l'URL de retour exacte. Pour une installation existante, exécutez sur le serveur : `sudo node /opt/nomade/current/scripts/nomade-enable-client.mjs chatgpt --callback '<URL exacte>'`, puis `sudo systemctl restart nomade-home`. Pour une nouvelle installation manuelle, utilisez `--chatgpt-callback <URL>`. NOMADE n'accepte aucun autre retour.
5. Créez le plugin, installez-le, puis connectez-vous sur la page d'autorisation NOMADE. Lecture et dépôt sont deux autorisations distinctes.
6. Collez le bloc de `INSTRUCTIONS.md` dans vos instructions personnalisées, un Projet ou un GPT, puis sélectionnez **Nomade ChatGPT** dans le chat.

Les libellés de ChatGPT changent selon l'offre et la version. L'accès aux serveurs MCP personnalisés dépend de votre abonnement et des restrictions de votre espace de travail.

Pour préparer le lecteur sur une installation guidée neuve, passez `--chatgpt-callback='<URL exacte>'` à `install.sh`. Si ChatGPT affiche `invalid_client`, vérifiez que le lecteur a été activé avec l’URL exacte et que le service a chargé sa configuration, puis relancez la connexion depuis ChatGPT. Le consentement reste une étape distincte. Un accord valide dans la console ne mesure pas l’activité de l’assistant.

## English

1. Verify the address: `node scripts/check-instance.mjs --client chatgpt https://your-host`.
2. On ChatGPT web, open **Plugins**, **+**, **Add custom MCP server**.
3. Name `Nomade ChatGPT`, URL `https://your-host/vault/mcp`, authentication **OAuth** with static credentials: client ID `nomade-home-chatgpt`, no client secret. Copy the description from `connector.template.json`.
4. ChatGPT shows the exact callback URL. On an existing installation, run `sudo node /opt/nomade/current/scripts/nomade-enable-client.mjs chatgpt --callback '<exact URL>'`, then `sudo systemctl restart nomade-home`. On a new manual installation use `--chatgpt-callback <URL>`; no other callback is accepted.
5. Create and install the plugin, then sign in on the NOMADE consent page.
6. Paste `INSTRUCTIONS.md` into Custom Instructions, a Project or a GPT, then select **Nomade ChatGPT** in the chat.

See `connector.template.json` for the values in one place. Labels vary by plan and version; custom MCP servers may be restricted by your workspace.

To prepare the reader during a fresh guided installation, pass `--chatgpt-callback='<exact URL>'` to `install.sh`. If ChatGPT shows `invalid_client`, verify the exact callback was enrolled and the service has loaded its configuration, then start the connection again from ChatGPT. Consent remains a separate step. A valid grant in the console does not measure assistant activity.
