# Use NOMADE

[Français](utiliser.md) · [English guide](en-index.md)

## Create the first project

If the owner has enabled project creation, ask a submission-authorized assistant to create a project. The `project_init` tool requires a stable ID, name, objective and the approved commit exposed by the reader. Reuse the same idempotency key when retrying after an interruption.

The owner grants this permission in `propose.projectInitIdentities` and in the runner’s `project_creation` policy. The policy lists permitted submission identities under `agents` and their daily creation quota under `max_per_day`. Report submission permission alone does not allow project creation.

The reader discovers the new project after publication. Creating a project grants no new submission permissions. With durable consent, adding a project expands the scope and requires an owner decision before publication.

## Discover and resume projects

A fresh installation contains this guide and no user projects. Assistants read the project map (N0) at the start of a conversation.

Ask “Let’s resume project X” or ask a specific question. NOMADE retrieves the status, decisions, blockers and next actions within a stated context budget. Results include their sources and flag contradictions and omissions. Contradicted decisions are marked as uncertain. Token budgets are estimates and depend on the model.

To read a source directly on Home, call `project_read_section` using its returned ID, `offset`, `budget` and cumulative `spent`. A successful direct read returns `{section: {...}}`; the original text is in `section.content`, alongside source path, lines, hash and pagination. Use `format: "flat"` for the legacy response. Unknown projects return 404 (`Unknown project`). An empty object is not evidence of a successful read.

## Submit a progress report

An assistant with submission permission can send a structured report containing status, decisions, blockers, next actions and references such as commits or pull requests.

- Submissions are encrypted, idempotent and quota-limited.
- The runner creates new files under `01_Inbox/AI_Reports/<project>/`. Existing files are preserved.
- Your publication policy controls visibility. Compliant reports may publish automatically on configured installations. Out-of-scope reports are held for your decision.
- Other assistants see a report after publication.

Use `vault_submit_report` when it is available to the authenticated submission identity. Its arguments are `base_commit_sha` (the approved commit from N0) and `report_json` (a serialized JSON object). The server generates canonical Markdown, the report ID, the proposal path and its idempotency key. Do not calculate these yourself.

The report uses schema 2: `schema_version`, `project_id`, `mission`, `revision`, `at` (UTC timestamp to the second), `source_ref`, `summary`, optional `completed`, `decisions`, `blockers`, `next_actions`, `references` and `supersedes` arrays. Each decision contains `key`, `text` and optional `refs`. A correction uses `supersedes: [{"key":"...","version":"previous-report-id"}]` and supplies a new decision with the same key. See the [complete contract and example](utiliser.md#déposer-des-avancées) and reuse the exact report and base when retrying. The legacy `vault_propose_note` remains available for clients generating canonical Markdown.

After submission, retain `proposal_id` and call `vault_get_proposal`. A `published` receipt with `receipt_attested: true` confirms publication. If `receipt_attested` is false, `status_detail` explains whether the receipt index is unavailable or has no entry for this proposal in the served generation. `owner_action: review_proposal` indicates that a held proposal requires an owner decision. Do not infer detailed refusal reasons; do not submit duplicates merely because the receipt still says `draft`. Refresh N0 and verify the published project or report when needed.

## Open the vault in Obsidian

The vault is a Git repository of Markdown files. Open it in Obsidian if desired. The official documentation under `00_NOMADE/` can be refreshed at each update.
