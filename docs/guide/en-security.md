# Security and backups

[Français](securite.md) · [English guide](en-index.md)

## Access controls

- Assistants use OAuth with PKCE, separate clients and individual consent. Revocation takes effect on the next request.
- The owner console uses a passkey or a secret and TOTP. The service limits sign-in attempts and generates credentials during installation.
- The console has its own port, usually 8443. Keep it on your tailnet or explicitly publish it using Funnel. To close Funnel, run `sudo node /opt/nomade/current/scripts/nomade-public.mjs off`.
- The public MCP listener limits all requests before token verification and applies a separate rate limit per assistant.
- Report submission uses create-only writes in the approved vault.

## Owner account recovery

Server administrators can issue a new time-limited, one-use setup link. NOMADE V1.0 does not issue recovery codes.

```bash
sudo node /opt/nomade/current/scripts/nomade-setup-link.mjs --recovery
```

Use the link on a browser that can reach the console. Set a new password at step 2, verify TOTP at step 3, then finish at step 6. Sign in, revoke the lost passkey and register a new one.

If the TOTP device was lost or the key exposed, replace `ownerTotpKey` on the server before generating the recovery link. Preserve the configuration file permissions and keep the new key private. Restart `nomade-home`, generate the link and scan the new QR code at step 3. Remove the retired NOMADE entry from your authenticator. The older key in `owner-bootstrap.json` is then obsolete. For suspected compromise, revoke any affected assistant grants from the console.

## Back up and restore

`scripts/nomade-backup.mjs` produces an authenticated encrypted archive (AES-256-GCM) containing the database, complete vault Git history and configuration. Keep the backup key off the machine as well. Archives can be copied to an external drive or share with bounded retention. The supplied systemd timer can make daily backups.

`scripts/nomade-restore.mjs` restores to a separate directory and optionally a new empty database. It verifies the key, each file and the vault history. The running installation is preserved.
