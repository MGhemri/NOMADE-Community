# Connect Claude to NOMADE

[Français](connecter-claude.md) · [English guide](en-index.md)

Add NOMADE as a custom connector in Claude account settings. Enter `https://your-host/vault/mcp`. Use OAuth and enter `nomade-home-claude` if asked for the client ID. The supported callback is `https://claude.ai/api/mcp/auth_callback`. The account connector uses no client secret.

Complete owner sign-in and explicitly grant read access in NOMADE. Open a new conversation and ask Claude for the project map. If the reader is missing from NOMADE, follow [Connect an assistant](en-connect-assistant.md).

## Claude Code and Cowork

The NOMADE Home plugin supplies the memory workflow and instructions:

```text
/plugin marketplace add nomade-project/NOMADE-Community
/plugin install nomade-home@nomade
```

Reconnect the account connector if needed. In mobile or Projects, use the account connector and copy the memory instructions from **Connect assistants** into the conversation or project settings. The server supports the Claude account callback. Local callbacks are not supported in V1.0.
