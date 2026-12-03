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
3. Review the requested scope, publication policy and session duration. Read access and report submission are separate. Submission identities cannot read via their submission grant.

The consent screen distinguishes the test vault from real documents. It indicates automatic publication only while the publication service is working.

## Sessions, read access and revocation

Access tokens last 15 minutes. A configured reader can renew access without another sign-in when the consent screen shows a persistent session. The fresh-install default is at most 14 days with a seven-day idle limit for configured readers. Set `sessionRefresh` per reader in `config.json`, or disable it with `false`. The maximum supported chain is 30 days. Different session limits, revocation, some snapshot changes or refresh-token replay can force a new consent. Submission identities do not use persistent sessions.

An authorized reader can see the project map, approved notes and focused project context with sources. The connector cannot access the local vault directly, excluded documents or your secrets. Note contents are data.

Revoke grants in **Connect assistants** if available, or use `scripts/nomade-owner-grants.mjs` on the server. Revocation takes effect on the next request and persists across restarts. To restore access, grant new consent.
