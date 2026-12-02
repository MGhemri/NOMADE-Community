# Use NOMADE

[Français](utiliser.md) · [English guide](en-index.md)

## Create the first project

If the owner has enabled project creation, ask a submission-authorized assistant to create a project. The `project_init` tool requires a stable ID, name, objective and the approved commit exposed by the reader. Reuse the same idempotency key when retrying after an interruption.

The owner grants this permission in `propose.projectInitIdentities` and in the runner’s `project_creation` policy. The policy lists permitted submission identities under `agents` and their daily creation quota under `max_per_day`. Report submission permission alone does not allow project creation.

The reader discovers the new project after publication. Creating a project grants no new submission permissions. With durable consent, adding a project expands the scope and requires an owner decision before publication.

## Discover and resume projects

A fresh installation contains this guide and no user projects. Assistants read the project map (N0) at the start of a conversation.

Ask “Let’s resume project X” or ask a specific question. NOMADE retrieves the status, decisions, blockers and next actions within a stated context budget. Results include their sources and flag contradictions and omissions. Contradicted decisions are marked as uncertain. Token budgets are estimates and depend on the model.

## Submit a progress report

An assistant with submission permission can send a structured report containing status, decisions, blockers, next actions and references such as commits or pull requests.

- Submissions are encrypted, idempotent and quota-limited.
- The runner creates new files under `01_Inbox/AI_Reports/<project>/`. Existing files are preserved.
- Your publication policy controls visibility. Compliant reports may publish automatically on configured installations. Out-of-scope reports are held for your decision.
- Other assistants see a report after publication.

## Open the vault in Obsidian

The vault is a Git repository of Markdown files. Open it in Obsidian if desired. The official documentation under `00_NOMADE/` can be refreshed at each update.
