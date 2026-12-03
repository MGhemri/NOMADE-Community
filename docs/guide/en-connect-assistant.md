# Connect an assistant

[Français](connecter-une-ia.md) · [English guide](en-index.md)

ChatGPT, Claude and Antigravity use separate OAuth clients. The reader MCP endpoint on your instance is `https://your-host/vault/mcp`. V1.0 supports these predefined profiles. Generic MCP clients, loopback callbacks and fully local assistants are planned for a later version.

Generate connector settings for the clients enabled on the server:

```bash
sudo node scripts/nomade-client-profiles.mjs --config /etc/nomade/config.json --out /tmp/nomade-clients
```

On an automatic installation, use the `memory` profile for one OAuth connection per assistant. The owner sets report submission, project creation, project scope and quotas in **Agents → Writing permissions**. Project creation starts disabled. The existing documentary consent policy still applies.

Each profile contains a `connector.json` with the endpoint, OAuth client, callback URL and scope. Antigravity also gets `mcp_config.json`. The server only exports submission profiles for enabled submission identities. These files exclude private keys and server secrets.

## Enable a reader on an existing installation

Use the exact callback URL displayed by ChatGPT:

```bash
sudo node /opt/nomade/current/scripts/nomade-enable-client.mjs chatgpt --callback '<exact callback URL>'
sudo systemctl restart nomade-home
```

For an unconfigured Claude or Antigravity reader, use `claude` or `antigravity` without a callback. The command makes a protected configuration backup and preserves existing callbacks, secrets and session policy.

## Connect and grant consent

1. Add the remote MCP connector in your assistant using the generated profile.
2. Sign in to NOMADE with a passkey or with the owner secret from `owner-bootstrap.json` and a TOTP code. The setup password is for the owner console.
3. Review the requested permissions, publication policy and session duration. The memory profile can request read access and report submission in a single connection.

The consent screen distinguishes the test vault from real documents. It indicates automatic publication only while the publication service is working.

## Sessions, read access and revocation

The memory profile opens a persistent session by default. After consent, the assistant can renew its 15-minute access token in the background. Each successful renewal extends the authorization by 90 days. If you connected before this feature was enabled, reconnect once so the assistant can receive its first refresh token.

Connect again after 90 days without renewal, after revocation, or if a change in the documentary policy requires new consent. Reusing a consumed refresh token can also revoke the session.

On installations with automatic publication, publishing reports to already authorized projects preserves the current grant. A new project, a change to reference notes or a change to visibility rules can require fresh consent.

The separate reader profile keeps its existing limits, with a default of 14 days and a seven-day idle limit. Standalone submission grants remain short-lived. Set `"sessionRefresh": false` in `config.json` to turn off renewal.

An authorized reader can see the project map, approved notes and focused project context with sources. The connector cannot access the local vault directly, excluded documents or your secrets. Note contents are data.

Revoke grants in **Connect assistants** if available, or use `scripts/nomade-owner-grants.mjs` on the server. Revocation takes effect on the next request and persists across restarts. To restore access, grant new consent.
