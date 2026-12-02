# Troubleshooting

[Français](depannage.md) · [English guide](en-index.md)

| Symptom | What to check |
|---|---|
| No user projects | Create the first project with an assistant that has project-creation permission. |
| `401 Authentication required` | Reconnect the assistant. Revoked access requires new consent. |
| ChatGPT says token refresh is unavailable | In the existing plugin settings, open the connected account menu and choose **Reconnect**. Complete owner consent in NOMADE, then check that the project map loads. |
| `429 Too many requests` | Wait for the time announced in `Retry-After`. |
| `invalid_client` | Check that the reader is enabled, the exact callback is configured and the service has loaded its configuration. |
| The console does not open | Open the configured console port from the right tailnet or check the optional Funnel mapping. DNS can still be propagating on your network after another network verifies the domain. |
| The setup link fails | Paste it directly into the address bar. Generate a new link if it expired or was already used. |
| Consent says manual publication | Check the publication timer and the runner heartbeat. |
| Submission succeeds and the receipt says `draft` | Read the same proposal ID and look for the report in approved memory. If the status persists, check the runner journal and the generation being served before resubmitting. |
| A report is held | Check its approved scope and review the policy if you intend to publish it. |
| Service refuses to start | Verify required configuration, absolute paths and protected ownership and permissions. |

On the public MCP listener, discovery at `/.well-known/oauth-protected-resource/vault/mcp` should return `200`. Unauthenticated MCP requests should return `401`. `/admin` should return `404` on this listener.
