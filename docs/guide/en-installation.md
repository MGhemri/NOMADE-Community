# Install NOMADE

[Français](installation.md) · [English guide](en-index.md)

For a fresh Debian or Raspberry Pi OS host, use the [bilingual automatic installation guide](installation-automatique.md). The installer requires a dedicated 64-bit Debian or Raspberry Pi OS 12/13 host with systemd, a terminal, Node 22 or 24 and MariaDB. First-time setup creates the service account, configuration and empty database. Existing installations need an application update procedure.

## Manual installation

1. Copy the intended Community checkout to `/opt/nomade/current` and use a dedicated `nomade` service account. Install the locked dependencies with `npm ci --omit=dev`.
2. Use `scripts/nomade-init.mjs` to generate a fresh configuration under `/etc/nomade` for the canonical HTTPS origin. Select the readers you want with `--claude`, `--antigravity` or `--chatgpt-callback <exact URL>`. Retain the protected owner bootstrap file and record the TOTP setup securely.
3. Create the dedicated MariaDB database and connector user, then run the migration tool documented in the [manual installation guide](installation.md#3-base-de-données).
4. Initialize the empty vault using `scripts/nomade-init-vault.mjs`. Create and activate the initial approved generation before exposing the reader. Keep configuration, certificates and private keys readable only by the required service account and administrators.
5. Install the service definition from `deploy/systemd/nomade-home.service`, reload systemd and start NOMADE. Follow the manual guide if you want to configure the optional owner runner and automatic publication. A report stays pending until the owner policy permits publication.
6. Start with the console on the designated tailnet or explicitly opt into Funnel. The console uses its own port. The public MCP and OAuth listener uses 443. Check the service and public discovery before connecting an assistant.
7. Issue a private, one-use link with `sudo node /opt/nomade/current/scripts/nomade-setup-link.mjs`. Paste it into your browser address bar. Create the owner account, verify TOTP, optionally register a WebAuthn passkey, review recovery and finish setup.
8. Configure an encrypted backup and store the recovery key separately. See [Security and backups](en-security.md).

The [French manual guide](installation.md) contains the detailed configuration and shell commands for each stage. The [automatic guide](installation-automatique.md) provides the complete guided procedure in English and French.
