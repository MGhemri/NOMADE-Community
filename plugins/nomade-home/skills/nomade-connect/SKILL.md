---
name: nomade-connect
description: Use when the user wants to connect Claude to their NOMADE instance, or when the NOMADE connector is missing or unauthorised. Guided, secret-free setup. Connecter Claude à NOMADE.
---

# NOMADE Home — connect Claude to NOMADE / Connecter Claude à NOMADE

One connector on the **Claude account** serves Claude on the web, desktop, mobile, Cowork and Claude Code signed in with that account: one connection, one shared memory.

## Steps / Étapes

1. Ask for the instance address (for example `https://nomade.example.org`).
2. Verify it: `node "${CLAUDE_PLUGIN_ROOT}/scripts/check-instance.mjs" <address>`. If it fails, show the message and stop; point to `docs/guide/depannage.md`.
3. Tell the user to open claude.ai, Settings, Connectors, add a custom connector, and enter the values printed by the checker:
   - Name: `NOMADE`
   - URL: `<origin>/vault/mcp`
   - Advanced, OAuth client ID: `nomade-home-claude` (no client secret)
4. The user signs in on the NOMADE consent page. Explain the choices: **read** and **deposit** are two separate grants; a persistent read session can be granted.
5. Verify with `/nomade-home:status`.

## Rules / Règles

- Never ask for, store or print a secret, owner secret, TOTP code or token. Ne demandez jamais de secret.
- The Claude client callback is `https://claude.ai/api/mcp/auth_callback`. Adding the server only through the Claude Code command line (`claude mcp add`) cannot sign in before NOMADE V1.1 (loopback callbacks). Use the account connector instead. Avant la V1.1, la ligne de commande seule ne peut pas s'authentifier.
- Expert shortcut: the four values above are all that is needed.
