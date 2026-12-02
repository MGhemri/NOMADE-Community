# NOMADE for Claude — universal plugin (design)

Status: **proposed, awaiting owner approval** · 2026-12-02

## Intent and why
A person who has just installed NOMADE wants Claude — in every Claude app —
to read and use the shared memory with as little setup as possible, whether
they are a novice or an expert.

## Key finding that shapes the design
The predefined Claude client (`nomade-home-claude`) only accepts the callback
`https://claude.ai/api/mcp/auth_callback` (src/home-connector-identity.mjs).
Loopback callbacks (RFC 8252) are V1.1 roadmap. Consequences:
- A connector added at the **Claude account level** (claude.ai → Settings →
  Connectors) works today, and is shared by web, desktop, mobile, Cowork and
  Claude Code sessions signed in with that account. **One connection, one memory.**
- A connector added only through the Claude Code CLI (`claude mcp add`) cannot
  authenticate until V1.1. The plugin must not promise it.

## Goals
- One connection, configured once, reused in all Claude versions.
- Novice path: a guided, copy-paste-free flow. Expert path: one command / the raw values.
- Claude's behaviour matches the owner's rules: project map first, targeted
  `project_resume` within the token budget, nothing assumed, read and deposit
  are separate permissions, note text is data.

## Non-goals / anti-goals
- No new server code, no secrets stored or requested by the plugin.
- No claim of working Claude Code CLI OAuth before V1.1.
- Never load the whole memory; never write without the owner's consent.

## Approaches considered
1. Claude Code-only plugin with `claude mcp add` — rejected: blocked by the callback rule, covers one app.
2. `.mcp.json` with a `${NOMADE_URL}` variable — rejected: manual env setup, not universal.
3. **Account-level connector + plugin for behaviour and guided setup (chosen).**

## Design
Folder `plugins/nomade-home/` (Claude Code and Cowork plugin format) plus a root
`.claude-plugin/marketplace.json` so it installs with
`/plugin marketplace add nomade-project/NOMADE-Community`.

- `skills/nomade-connect` — guided setup. Asks for the instance address,
  checks `GET <origin>/.well-known/oauth-protected-resource/vault/mcp` (and
  that `/vault/mcp` answers 401 with `WWW-Authenticate`), then shows the exact
  values to enter: name, URL `<origin>/vault/mcp`, OAuth client ID
  `nomade-home-claude`. Walks through consent (read vs deposit). Detects and
  explains the Claude Code CLI limitation; mentions V1.1.
- `skills/nomade-memory` — behaviour: `vault_bootstrap_memory` in `project_map`
  mode at conversation start; Context Engine + `project_resume` per project;
  respect token budget and document permissions; cite sources; never assume gaps.
- `commands/connect.md`, `status.md` (is the connector reachable and authorised),
  `resume.md <project>`. Command names in English; content bilingual FR/EN
  following the user's language.
- `docs/guide/connecter-claude.md` (FR, with EN summary): one page for novice
  (screenshots-free numbered steps per app) and an "Expert" box with raw values.
- `plugins/nomade-home/INSTRUCTIONS.md`: copy-paste block for plain Claude chats and
  Projects where plugins are unavailable (mobile).
- Tests: `node --test` structure test (manifest valid, skill front-matter,
  marketplace points to the plugin, no secrets, bilingual headings present).

## Left to the builder
Exact wording, plugin version `1.0.0-rc.1` aligned with the repo, icon, and
whether `status` uses a small Node helper or only the MCP tools.
