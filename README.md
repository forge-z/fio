<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/fio-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/fio-light.svg">
  <img alt="fio" src="docs/assets/fio-light.svg" width="144">
</picture>

**Introducing fio:** Run a coding agent from a private Telegram or WhatsApp conversation. Fio connects a messaging account to a local agent program (a **harness**) using the Agent Client Protocol (ACP). You host the relay; your model provider still processes prompts and may charge for them.

**Beta:** Start with one trusted user. Bots share an operating-system user, not a security sandbox. Read [security](SECURITY.md) before granting access to files or tools.

## Get your first reply

You need Docker with Compose v2.24 or later, outbound internet access, a supported agent account and one gateway credential. For Telegram, create a bot with BotFather and have your numeric Telegram user ID ready. For WhatsApp, check [Agent Platform eligibility and pairing](docs/whatsapp-agent.md) first.

1. **Start the service.** Clone or download this repository and open a private interactive terminal in the directory containing `docker-compose.yml`. Run:

   ```sh
   docker compose config -q
   docker compose up -d --build
   docker compose exec fio fio setup
   ```

   Use the interactive setup to create and update your configuration; you do not need to copy or edit `fio.example.yaml`.

   If you see `Harness ACP` instead of **Fio setup**, stop with Ctrl-C and reopen setup in a terminal without pipes or `-T`. Over SSH, allocate a terminal with `ssh -t` when passing a command.

   **No credentials yet?** Stop before signing in. You can [check the console offline](docs/setup-testing.md#with-docker) after the build. This checks local commands only, not messaging or model access.

   Using Coolify? [Create the Compose resource](docs/coolify.md) instead, then continue below. A fresh container waits for configuration and may initially show as unhealthy.

2. **Sign in.** In the interactive terminal choose **Harnesses → New**, select your harness and give the account a tag, for example `personal`. Confirming the tag immediately installs the CLI if needed, saves the account and starts login. Finish the provider prompts and press `s` in Harnesses. To retry a saved login, run `fio login <tag>` in the container, for example `fio login personal`.

   When **fio setup → Harnesses → New** first installs Antigravity CLI or Devin CLI, choose an approval mode for chat sessions (you can change it later in **fio setup → Harnesses → Approval mode**). **Agent-managed** (Enter) keeps the agent's current mode. For Antigravity, **Default** asks as needed and [**Auto**](https://antigravity.google/docs/cli/modes/) approves edits and commands without asking (when Antigravity ACP exposes `accept-edits` instead of a native `auto` mode, fio selects `accept-edits` and auto-approves ACP permission requests for that chat). For Devin CLI, **Code** accepts edits and asks for other tools, **Smart** auto-approves actions Devin judges safe, and **Bypass** auto-approves all tool calls unless organization policy requires approval. Enable **Auto** or **Bypass** only for workspaces you trust. Existing per-bot `approvals.antigravity_mode` and `approvals.devin_mode` settings in `fio.yaml` take precedence.

3. **Connect a bot.** Open **Bots → New bot**, choose **Name** and enter `desk`. Open **Gateway**, select the channel and paste its token at the hidden prompt. For Telegram enter your [numeric user ID](docs/telegram.md) (required). Then select your account under **Harness** and follow any model and thinking prompts. **Press `s` at each of three levels:** the bot editor, then **Bots**, then **Fio setup → Save and restart**. Choosing `b` in Bots discards the new bot. The container starts the relay automatically. Do not start another `fio run`.

4. **Check both paths.** For WhatsApp, read the [live compatibility warning](docs/whatsapp-agent.md#chat-controls) first. In the authorized private chat, send `/status`. A status reply confirms routing, not model access. Now send “Reply with the word violet without using tools.” A model reply in that same chat verifies the round trip. If either step fails, [diagnose the missing reply](docs/operations.md).

## Next steps

- [Telegram commands and approvals](docs/telegram.md) · [WhatsApp commands and limits](docs/whatsapp-agent.md)
- [Accounts, tags and switching](docs/harness-switching.md) · [MCP servers and web tools](docs/tools.md)
- [Bot teams](docs/tools.md#bot-teams) · Set shared tags in **fio setup → Bots → Edit bot → Team**.
- [Memory, deletion and continuity](docs/memory.md) · [Reminders and scheduled tasks](docs/crons.md)
- [Local Agent Skills](docs/tools.md#local-agent-skills) · Manage each bot's catalog in **fio setup → Bots → Edit bot → Skills**.
- [Local CRM](docs/crm.md) · Manage companies, contacts, deals and follow-ups from the terminal.
- [CLI reference, backups and troubleshooting](docs/operations.md) · [Usage reports](docs/telemetry.md)
- [Advanced configuration reference](docs/operations.md#advanced-configuration) · [Architecture](docs/architecture.md) · [Contributing](CONTRIBUTING.md) · [License](LICENSE)

For scripted setup, see [agent and MCP options](docs/tools.md) and [harness selectors](docs/harness-switching.md). Run `fio --help` inside the container for the installed command list.
