# Connecter mes IA / Connect your AI assistants

## Français

Depuis la console propriétaire, ouvrez **Connecter mes IA**. Les trois assistants sont présentés même si leurs clients OAuth ne sont pas configurés.

- Copiez les paramètres fournis par votre installation : URL MCP, identifiant de client, domaine de retour OAuth.
- Suivez le guide de connexion de votre assistant puis autorisez la lecture ou le dépôt séparément.
- Copiez les instructions de mémoire dans votre assistant pour commencer chaque conversation par la carte des projets et reprendre uniquement le projet utile.
- Actualisez la page pour lire le nombre d'accords OAuth non expirés et non révoqués. Un accord valide ne garantit pas que l'assistant est connecté à cet instant. En cas d'erreur de lecture, l'état est inconnu.
- Pour révoquer, choisissez le profil concerné et confirmez la révocation de ses accords existants. Les jetons associés sont invalidés par le mécanisme durable de révocation du serveur. La configuration du client reste intacte.

Les intégrations non configurées nécessitent une intervention sur le serveur. Voir [Connecter une IA](guide/connecter-une-ia.md) et [Installation](guide/installation.md). Aucune clé privée, aucun jeton OAuth ni contenu de la mémoire n'est affiché dans le centre de connexion.

## English

Open **Connecter mes IA** (Connect my AI assistants) in the owner console. All three assistants are shown even if their OAuth clients are not configured.

- Copy your installation's MCP URL, client ID and OAuth callback host.
- Follow your assistant's connection guide and authorize reading or submitting separately.
- Copy the memory instructions into your assistant so each conversation starts with the project map and retrieves only the relevant project.
- Refresh the page to read the number of unexpired, non-revoked OAuth grants. A valid grant does not prove that an assistant is currently connected. A read error is displayed as unknown.
- To revoke access, choose the relevant profile and confirm revocation of its existing grants. Associated tokens are invalidated through the server's durable revocation mechanism. The client configuration remains unchanged.

Unconfigured integrations require server-side setup. See [Connecting an AI](guide/connecter-une-ia.md) and [Installation](guide/installation.md). The connection center displays no private keys, OAuth tokens or memory content.
