# Connect tools

Start without integrations. Add one at a time and check the result in a new session. Tool access depends on the selected adapter, not just on a successful configuration save.

## Bot teams

In `fio setup`, choose **Bots → New bot** or **Bots → Edit bot**, then choose **Team**. Enter one or more comma-separated tags, for example `research, support`. Press Enter to keep the current tags or enter `-` to clear them. Press `s` in the bot editor, in **Bots**, then in the main menu to apply. Repeat for each teammate. Tags are case-sensitive, and bots with no tags are not part of a team.

Bots running in the same `fio run` process can delegate asynchronously to any other running bot that shares at least one tag, including headless bots with no gateway. No URLs, ports, tokens, or hand-edited configuration are needed. Older HTTP collaboration settings are no longer used; setup removes them on save.

Ask a bot in an authorized chat to list teammates, delegate a task, check status, or cancel an open task. The built-in `team` tool lists teammates and open tasks with no arguments (or `action: "list"`), starts a background delegation with `bot` and `task` (or `action: "delegate"`), and inspects or cancels a task with `action: "status"` or `action: "cancel"` and `task_id`. The requesting turn gets an ID immediately. Limits are four delegations per turn and 16 open tasks per conversation.

**How replies come back:** Each direct task returns its own labeled reply or failure notice. Replies can arrive out of order, including after another turn in the same session. Fio uses its SQLite task IDs, not names or inferred ACP activity. A nested task's result is available through `status` to its requesting task while that parent is active; it isn't forwarded separately to the chat. Delivery doesn't start another model turn or rerun a task.

- A return requires the original bot, gateway identity, active session, chat and topic, a current team link and authorization for all original senders. Group replies go to the group, not to a private chat. Task lookups also require the original sender set. A session change can suppress a late reply.
- `/stop` and `/new` cancel open team work and withdraw pending team replies in that conversation. They can't recall a message already handed to the channel.
- Task state (`open`, `done`, `failed`, `cancelled`) is separate from delivery. Restart marks interrupted work failed. Fio rechecks pending replies before dispatch, including after an offline period or restart. An uncertain send is **not** retried. Check the chat and task status before requesting more work.

Each delegated task starts a separate session with the receiving bot's workspace, harness and memory tool, not either bot's chat history. Only the task and the reply go between bots; delegated sessions do not have gateway tools, configured external MCP servers, or interactive approvals. Calls cannot revisit a bot already in the call chain and have a nesting limit. Only group bots whose operators, workspaces and data you trust to collaborate; team tags are not a security sandbox.

When the model hits its output limit, any reply it already produced is returned with a warning that it may be incomplete. Fio also adds a notice when it cuts a teammate reply at 12,000 characters. Both notices appear in the delivered result and in task status.

For an internal headless bot with no chat gateway, choose **Gateway → 3 - None** in **New bot** or **Edit bot** (or omit `channel` / set it to `null` in YAML). Every bot must configure either a gateway (Telegram or WhatsApp) or at least one `team` tag; headless bots with no team tags are rejected by both `fio setup` and config validation so unreachable orphan bots cannot be saved. A headless bot receives delegated team tasks under `fio run` and can also be talked to directly with `fio chat --bot <name>`.

## MCP for one bot

Model Context Protocol (MCP) servers expose tools to the agent. Open `fio setup` → **Bots**. Choose **New bot** and set its name, harness and gateway, or choose **Edit bot** and select an existing bot. Open **MCP**. For Executor HTTP OAuth, choose **Executor custom connection link + OAuth PKCE** and follow the browser prompts. For the local stdio bridge, choose [Executor CLI](executor-cli.md) and sign in to a named connection.

To connect a custom server, choose **5 - Custom URL**.

1. Give it a short name such as `docs`. Use English letters, digits, dots, underscores or hyphens. Start with a letter or digit.
2. Enter the trusted final HTTPS endpoint, such as `https://tools.example/mcp`. Use a URL that does not redirect, even to another path on the same host. Leave out credentials, query strings and fragments. The URL is saved in `fio.yaml`.
3. Choose how to connect.
   - **1 - No authentication** connects without sending a key.
   - **2 - API key or Bearer token** asks for the key in a hidden prompt. Enter the key alone. Fio sends it as a Bearer token.
   - **3 - Sign in with OAuth** gives you a browser link. Check the site and the permissions before you approve. Copy the full final address from your browser, even if the page fails to load. Paste it into the hidden prompt within 15 minutes. Keep that address private.
4. Press `s` in MCP, the bot editor, **Bots** and finally the main menu to [apply changes](operations.md#apply-changes). Press `b` in MCP to discard that visit. At the OAuth callback prompt, press Ctrl+C to cancel that sign-in.

Fio tries automatic registration first. If it asks for a **public client ID**, ask the service administrator to register a public native OAuth client with **the exact redirect URI shown by Fio**, including any path suffix. Enter only the client ID. Never enter a client secret. Fio checks the exact issuer and redirect URI again before using that ID. If either changed, verify the service with its administrator and start sign-in again. The service must support S256 PKCE and refresh tokens. If it lists supported grants, it must include both `authorization_code` and `refresh_token`.

When the authorization server advertises support for the `iss` response parameter, Fio uses `http://127.0.0.1:33418/callback` and requires `iss` to match the issuer exactly. Otherwise Fio appends `/` and the SHA-256 hash of the exact issuer string to that path. This keeps callbacks distinct even when the server omits `iss`. Custom servers can issue long authorization codes. The entire pasted callback URL must fit within 65,536 characters.

OAuth requires HTTPS on the standard port (443) and uses public IPs by default. The protected resource metadata must identify the exact URL you entered. The sign-in service can use a separate host. Its authorization, token and registration endpoints must share its origin. Fio uses the advertised permissions and checks the callback before sending the code. If the service refuses a refresh, sign in again.

### Private MCP OAuth hosts

If the Fio machine can reach an MCP server over a LAN or VPN, add its hostname to a single top-level line in `fio.yaml`. For example, this enables OAuth for GOWA at `https://gowa.forgez.me/mcp`:

```yaml
mcp_private_hosts: gowa.forgez.me
```

List exact DNS hostnames separated by commas, without wildcards, IP literals, ports, schemes or paths. Names must contain a dot and are matched without regard to case. Omit the line or leave it blank for public-only access. Changes take effect on the next reload or restart.

Only listed endpoints can use private IPv4 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` and Tailscale's `100.64.0.0/10`) or IPv6 ULA (`fc00::/7`). Fio rejects mixed public/private DNS answers, loopback, link-local (including cloud metadata), unspecified, multicast, broadcast and documentation addresses. A separate private sign-in host must be listed by its own name. The exception applies only to MCP OAuth and the OAuth proxy; it does not change web browsing or extraction.

Only list hosts you control or trust: this gives MCP OAuth access from Fio to that internal host. The browser you use for consent must also be able to reach the sign-in service. When signing in to GOWA, authorize only the device and WhatsApp scopes you need.

### Credentials and maintenance

Fio saves only a credential reference in YAML. It keeps keys and tokens in private files under the data directory. Each OAuth login belongs to one bot, server name and exact URL. Fio refreshes tokens for open sessions and scheduled tasks, including after a restart. The harness uses a local proxy for OAuth requests. For a manually entered key, the harness receives the Bearer header directly and controls redirects. Use only a trusted harness.

The relay refreshes long-lived tokens five minutes before expiry. For short-lived tokens it checks again halfway through the new lifetime, with at least one second between refreshes. It retries temporary failures such as DNS outages after a pause.

The relay and CLI share a private reservation for each saved refresh token. If another process is refreshing, Fio waits up to three seconds for the result. If the exchange may have reached the service but Fio could not save the result, it keeps the reservation across restarts to prevent reuse. A crash can also leave a reservation behind. If the login stays unavailable, sign in again. Leave the private files in `credentials/` intact.

Use a unique name and URL for each server. To edit a custom server, enter its name again and supply the URL. At **Authentication**, Enter keeps the current settings for the same URL. Choose a method again to replace them. A different URL requires a fresh choice. To disconnect, choose **Remove MCP server**, select the server, confirm and repeat the saves. Revoke external access separately.

Inside the container, list configured servers with `fio setup mcp --bot desk`. To add a custom HTTPS server, replace the example URL with a trusted final endpoint that does not redirect and supply `DOCS_TOKEN` in the runtime environment first.

```sh
fio setup mcp --bot desk --add docs --url https://tools.example/mcp --bearer-env DOCS_TOKEN
```

`--bearer-env` takes the variable **name**, not the secret. For a trusted local stdio program, use `--command` with its installed path instead of the URL and bearer options. Restart the relay after file changes.

`fio setup mcp --bot desk --check` starts programs or contacts servers to initialize and list tools. It does not call the listed tools. A successful check does not prove the harness supports HTTP MCP or that an operation is authorized. Check `/status` after a session starts. Legacy Pi is not equivalent to **Pi with MCP**; prefer the latter for MCP and expect approval prompts. Do not depend on interactive approvals in [unattended tasks](crons.md).

## Local Agent Skills

Copy each trusted [Agent Skills](https://agentskills.io/specification) directory to `<data_dir>/skills/<name>/` (by default `data/skills/<name>/` next to `fio.yaml`). For example, save this as `data/skills/release-notes/SKILL.md`:

```markdown
---
name: release-notes
description: Draft release notes from a changelog.
metadata:
  requires-bins: git
  requires-env: RELEASE_PROJECT
---

Group changes by feature and mention breaking changes first.
```

Go to **fio setup → Bots → Edit bot → Skills** (also available while creating a bot). Add the directory name to that bot's catalog and enable Skills, then save each menu and choose **Save and restart**. The catalog is listed in the Skills menu; remove an entry without deleting its files, or disable Skills without clearing the list. Each bot opts in separately, even if it shares a skill directory with another bot.

Only names and descriptions are indexed in ordinary prompts. In chat, `/skill` lists the bot's available skills and `/skill release-notes` displays the Markdown body without starting an agent turn. Agents whose harness forwards MCP can use the read-only `fio-skills` server: `skill_list` returns the same index and `skill_read` reads a body by name. Skill files are guidance only: they do not grant permissions, change approvals, install tools, or execute scripts. Fio does not download skills or serve other bundled files. Use regular UTF-8 Markdown files, not symlinks; each bot can list up to 32 skills and each `SKILL.md` can be up to 32 KiB.

Run `fio doctor` to check catalog entries, including disabled catalogs. The optional `metadata.requires-bins` and `metadata.requires-env` are space-separated names. Doctor checks for executables on the bot's PATH and nonempty variables in the bot's effective agent environment without executing prerequisites, printing their values, or changing the catalog.

### Promote a learned procedure

In **fio setup → Bots → Edit bot → Skills**, enable Skills and **Enable procedure promotion** for the bot, then save and restart. Promotion is off by default (`skills.procedure_promotion: false`). Use the local console or the owner's private chat (the sole allowed Telegram user or private WhatsApp owner). Find an active procedure's source `#ID` under **Procedures** in `/memory`.

- `/skill promote #ID private` previews a skill available only in this bot's owner chat, not in groups or background tasks.
- `/skill promote #ID shared` previews a skill available throughout this bot, including groups, scheduled tasks and tasks delegated to it by teammates. It is not installed on other bots.

Fio displays the new-file diff and source provenance. Send the exact `/skill promote confirm <code>` shown within five minutes, or send `/skill promote cancel` to discard the preview. If the source is no longer active or its contents or memory revision changed, preview it again. Learning and previewing never write a skill, and promotion never overwrites one.

On confirmation, `procedure-<ID>/SKILL.md` appears in the selected scope without a restart. The file contains the reviewed steps and provenance (source ID, bot and scope), not the whole conversation. It lives under `<data_dir>/skills/.promoted/<bot>/shared/` or `<data_dir>/skills/.promoted/<bot>/private/<owner-key>/`. The owner key is derived from the channel and owner chat. Promoted skills count toward the catalog limit and are independent copies: changing or forgetting the source or turning off promotion does not remove an existing skill. Delete its promoted directory to unpublish it, or disable Skills to stop serving the catalog.

## Search and extraction for all bots

Open **Search & extract → Primary provider**, choose a service such as Tavily and enter its key privately. Optionally choose a different fallback. Press `s` in **Search & extract**, then `s` at the root. Both operations use the selected order. Selecting **None** for the primary clears the fallback and disables both operations. This is not a per-bot switch.

Run `fio setup web` to open just this menu. It also needs an interactive terminal. Saving a change writes `web.json` in the data directory and requests a restart if the bot configuration already exists.

For Tavily, check `TAVILY_API_KEY_FILE` before `TAVILY_API_KEY` and then the saved key if authentication fails. An invalid file override can prevent use of a saved key. Queries and URLs may reach both providers and incur charges. Do not submit private links. Treat retrieved instructions as untrusted.

## Model and effort

Open **Bots → Edit bot → desk → Harness**. Select the account to discover model and thinking choices. Discovery can launch the adapter and contact the provider. The terminal equivalent, `fio setup agent --bot desk`, inspects advertised choices. To set a default, append `--model` or `--effort` followed by an ID from that adapter. Do not guess IDs. The scripted command saves to YAML but does not restart the relay; restart it to apply changes and check the next session. See [Telegram](telegram.md) and [WhatsApp](whatsapp-agent.md#chat-controls) for channel-specific overrides.
