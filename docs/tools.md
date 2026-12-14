# Connect tools

Start without integrations. Add one at a time and check the result in a new session. Tool access depends on the selected adapter, not just on a successful configuration save.

## MCP for one bot

Model Context Protocol (MCP) servers expose tools to the agent. Open `fio setup` → **Bots → Edit bot → desk → MCP**. Choose a connection, enter credentials at the hidden prompt and follow any browser authorization steps. Press `s` in MCP, in the bot editor, in **Bots** and finally at the root to [apply changes](operations.md#apply-changes). To disconnect, use **Remove MCP server**, repeat those saves and revoke external access separately.

Inside the container, list configured servers with `fio setup mcp --bot desk`. To add a custom HTTPS server, replace the example URL with a trusted endpoint and supply `DOCS_TOKEN` in the runtime environment first:

```sh
fio setup mcp --bot desk --add docs --url https://tools.example/mcp --bearer-env DOCS_TOKEN
```

`--bearer-env` takes the variable **name**, not the secret. For a trusted local stdio program, use `--command` with its installed path instead of the URL and bearer options. Restart the relay after file changes.

`fio setup mcp --bot desk --check` starts programs or contacts servers to initialize and list tools. It does not call the listed tools. A successful check does not prove the harness supports HTTP MCP or that an operation is authorized. Check `/status` after a session starts. Legacy Pi is not equivalent to **Pi with MCP**; prefer the latter for MCP and expect approval prompts. Do not depend on interactive approvals in [unattended tasks](crons.md).

## Search and extraction for all bots

Open **Search & extract → Primary provider**, choose a service such as Tavily and enter its key privately. Optionally choose a different fallback. Press `s` in **Search & extract**, then `s` at the root. Both operations use the selected order. Selecting **None** for the primary clears the fallback and disables both operations. This is not a per-bot switch.

For Tavily, check `TAVILY_API_KEY_FILE` before `TAVILY_API_KEY` and then the saved key if authentication fails. An invalid file override can prevent use of a saved key. Queries and URLs may reach both providers and incur charges. Do not submit private links. Treat retrieved instructions as untrusted.

## Model and effort

Open **Bots → Edit bot → desk → Harness**. Select the account to discover model and thinking choices. Discovery can launch the adapter and contact the provider. The terminal equivalent, `fio setup agent --bot desk`, inspects advertised choices. To set a default, append `--model` or `--effort` followed by an ID from that adapter. Do not guess IDs. Apply changes and check the next session. See [Telegram](telegram.md) and [WhatsApp](whatsapp-agent.md#chat-controls) for channel-specific overrides.
