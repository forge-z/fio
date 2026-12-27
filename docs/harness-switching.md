# Accounts, tags and switching

A **harness** is the executable that talks to a model. An **account** is a login for that harness. Its **tag** is your local label. A **bot** binds one account to a gateway and workspace. For example, `desk` can use the `personal` account for Codex. Use `desk` with `--bot`, but `personal` with `fio login`.

## Add or repair a login

Run `fio setup` in a private interactive container terminal. Choose **Harnesses → New** for a new installation or **Add account** for another login on an installed harness. Pick a unique tag. Confirming the tag installs the CLI if necessary, saves the account immediately and starts interactive login. Going back does not undo installation or account creation. If sign-in fails after the tag is saved, run `fio login <tag>` in the container, for example `fio login personal`. Quote tags with spaces. Do not create another account just to retry. Signing in does not select that account for a bot.

`fio login <harness>` can also offer to add the first named account for an already installed harness that supports new accounts. Once that harness has named accounts, use the saved tag rather than the harness name.

- Antigravity CLI, Claude Code, Codex and Devin CLI have provider-specific login prompts. Follow the URL or device instructions in the terminal. Return codes only to the sign-in prompt.
- For GitHub Copilot and Pi with MCP, use `/login` in the **provider CLI**, not the bot chat. Select a provider when Pi asks.
- For OpenCode, choose the native flow or enter an OpenCode Go key at the hidden prompt. Saving a key is not proof it works.

In interactive chats, Fio's OpenCode ACP launch skips OpenCode's extra confirmation for paths outside the workspace. This is not a filesystem sandbox; other OpenCode rules (such as confirmation for reading `.env` files) still apply. If you already set OpenCode's native `OPENCODE_PERMISSION` environment variable, Fio uses that policy instead. For example, set it to `{"external_directory":"ask"}` in Fio's runtime environment to keep that confirmation.

Named accounts use separate login homes but share installed binaries. Use `s` in Harnesses and then `s` at the root to publish staged edits. **Rename tag** changes the label, not the provider identity. **Remove account** is not credential revocation: login files remain. Rebind dependent bots first and revoke unwanted credentials with the provider. An installed default account is not interchangeable with a named account.

Choose **Harnesses → Check for updates** to compare your installed npm harness packages with their latest stable releases. Select a harness and confirm to install the listed versions for all its accounts. Updates take effect on disk immediately, without changing your accounts or bot configuration. Restart Fio to use the new versions across running sessions. This menu does not update Antigravity CLI, Devin CLI or Pi with MCP, whose installation versions are defined by the Fio release.

## Change the account for a bot

Use **Bots → Edit bot → desk → Harness** and [apply the draft](operations.md#apply-changes) or list selectors inside the container:

```sh
fio setup harness --bot desk --list
```

Use the exact selector printed by the list. For example, with two named Claude accounts, `fio setup harness --bot desk --use 'claude work'` selects the one tagged `work`. In a private Telegram chat on a bot with one authorized user, use `/harness`, `/harness current` or `/harness use claude work`. On [private WhatsApp](whatsapp-agent.md#chat-controls), a switch requires a separate confirmation code. There is no automatic provider failover.

Wait for active turns, approvals and scheduled tasks to finish. Validation may launch the target adapter and contact the provider. Wait for the final result, not just a validation message. Check `/status` before retrying an uncertain switch. A switch changes billing and account access for **everyone using that bot**. Its workspace, schedules and configured tools remain. Review [what the next account can see](memory.md#changing-sessions-or-accounts) first.

For model and effort settings, see [agent discovery](tools.md#model-and-effort).

## Manual recovery after an interrupted turn

In a single-user private Telegram chat (not a topic) or as the private WhatsApp owner, send `/harness recovery`. This is a **review**, not a retry or a switch. It works even when the harness did not explain the failure.

1. Check the chat, files and external services for partial results. Even without a visible tool call, an action may have completed. Do not resend the original request. Wait for running tasks and approvals to finish.
2. If usage is limited, you can wait for the provider to reset it. To change models, review `/model`. For a different account, review the costs, permissions and [history that future prompts can share](memory.md#changing-sessions-or-accounts). Only if you accept those changes, use the ordinary `/harness` controls above. On WhatsApp, opening the review invalidates any pending switch code, like other intervening messages.
3. Verify the result with `/status`. If work remains, give a new instruction limited to what is still needed. Switching back is also manual.

The review itself never launches an adapter, checks a login, queries quota, sends context to a model or changes the bot's account. When idle, it can show up to eight other locally configured accounts, not a ranking or a guarantee of availability. Unbound defaults that require login checks are omitted. Review is unavailable with active temporary context. The separate model and harness pickers may run checks; `/status` can check MCP servers.

**What the warning means.** For a single, ordinary owner text, Fio recognizes the unstable ACP v1 `Quota exceeded` error (`-32003`) from `session/prompt`. The failure reply and `/status` can flag that report and observed tool activity. The in-memory indicator appears for up to 15 minutes, scoped to the chat and session. A new regular turn, harness switch or restart clears it. Normal message and delivery retention still applies.

Adapters may omit that code. Error text, HTTP 429, overload, authentication failures, context usage and token limits are not evidence of exhausted account quota. There is no balance or reset-time estimate. ACP does not establish which actions committed or provide a safe answer-only continuation across harnesses. Fio never automatically routes, resumes or replays a failed turn for recovery.
