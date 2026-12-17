# Operate and recover Fio

Run `docker compose` commands from the project directory on the host. Run `fio` commands in the container as the service user. For Coolify, use the service terminal and logs instead.

## CLI reference

| Command                               | What it does                                                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `fio setup`                           | Opens the interactive menu for harness accounts, bots, and search and extraction.                             |
| `fio login personal`                  | Signs in to the saved account tagged `personal`; it does not change a bot's account.                          |
| `fio run`                             | Starts enabled bots. The supplied container already runs this command after the first configuration is saved. |
| `fio chat --bot desk`                 | Opens a separate console conversation for the saved bot `desk`.                                               |
| `fio doctor --json`                   | Prints machine-readable diagnostics; omit `--json` for a text report.                                         |
| `fio check-whatsapp --bot desk`       | Checks the selected WhatsApp bot's key against the live API.                                                  |
| `fio telemetry --bot desk --hours 24` | Reads recorded usage for that bot across chats. The default is 24 hours.                                      |

For targeted setup, see [account listing and switching](harness-switching.md), [agent and MCP settings](tools.md), and [the search and extraction menu](tools.md#search-and-extraction-for-all-bots). Run `fio --help` for the installed command list.

## Diagnose a missing reply

Start with `fio doctor` (or `docker compose exec fio fio doctor`). Add `--json`
for machine-readable output. It checks the configuration, missing environment
variables, the saved gateway readiness snapshot, SQLite, recent Smart Cron
failures, and pending or stuck deliveries. It reports up to 10 recent problem
runs and 10 outbox items; a delivery still sending after five minutes is
reported as stuck. A stale readiness snapshot refers to a PID no longer present.

The report identifies bots and MCPs by their 1-based positions in `fio.yaml`.
It omits credentials, message/report contents and raw errors; it shows recorded
errors only when they match known, safe diagnostics. Harness probes run only
`--version`; MCP probes initialize and list tools, but never call them or refresh
Fio's OAuth credentials. Package runners are not started. Run doctor only with
a configuration whose executables and MCP servers you trust.

If `fio chat --bot desk` reports `ENOENT` for `/data/fio.yaml` on a fresh install, there is no saved configuration yet. The console needs a configured bot too. Finish [setup](../README.md#get-your-first-reply) or use the [offline example](setup-testing.md#with-docker) instead. Replace `desk` with your saved bot name, not the account tag.

1. **Check the process.** Run `docker compose ps` and `docker compose logs --tail 80 fio` privately. Waiting for initial configuration? Complete [setup](../README.md#get-your-first-reply). A healthy process can still skip a disabled bot, invalid configuration or missing token. Read the line for your bot name.
2. **No reply to `/status`?** Check the Telegram sender ID or [WhatsApp owner](whatsapp-agent.md), then confirm that only one process polls the token. A rejected key needs correction, not repeated restarts. A saved gateway secret takes precedence over the environment variable of the same name.
3. **Status works but ordinary text fails?** Check the account tag, provider login and any pending approval. Run `docker compose exec fio fio chat --bot desk` and try `/status` followed by a short test prompt. This uses a separate console session, not the messaging gateway. A normal prompt can use tools and incur charges. Ctrl-D exits after pending work. If login is required, [sign in to the bound account](harness-switching.md).
4. **Only a tool fails?** Check the [server and adapter](tools.md) separately. A successful listing is not a successful tool call. For a missed scheduled notification, inspect [run history](crons.md#why-no-message-arrived).

If a turn was interrupted or delivery is uncertain, check the destination before resending. Canceling work does not reverse external effects.

### Gateway readiness

The Compose health check only verifies that `fio run` is alive. A stopped gateway does not make the container unhealthy. For Telegram and WhatsApp, run `docker compose exec fio cat /data/readiness.json` (or read `readiness.json` in your configured data directory). The snapshot identifies the relay PID and lists each gateway by bot name with its status, reason and the UTC time that status or reason last changed:

- `ready`: the gateway polled successfully. This does not verify the bot's agent login, tools or reply delivery.
- `degraded`: the first poll has not succeeded yet, or the gateway is retrying a poll or inbound handoff.
- `stopped`: the gateway is not polling. Check the bot's log for the required action, then reload through setup.

Console, disabled and skipped bots are not listed; check the process log for skip diagnostics. An empty `gateways` map means there are no tracked messaging gateways. The snapshot is updated on transitions and reloads, and reflects the last run if the process exits unexpectedly, so check process liveness separately.

## Apply changes

Run `docker compose exec fio fio setup` in a terminal. For an existing bot, choose **Bots → Edit bot** and select its name.

1. Press `s` in the editor to keep the draft, then `s` in **Bots** to return to the main menu. `b` restores the current section to its state on entry, including discarding bot edits made during that visit. Neither section save publishes the bot.
2. Review **Unsaved changes**. Press `s` at the root (**Save and restart**) to apply staged changes together and request one restart. With no changes there is no restart. [New accounts and sign-in](harness-switching.md#add-or-repair-a-login) take effect immediately, not at root save.
3. Read the result. If only some sections were written, check **Already saved**, correct the problem and save again. If restart is unconfirmed, inspect the running service and logs before restarting manually.

A global reload skips invalid bots and bots without gateway tokens, just like startup. It still applies the configuration for runnable bots. If none are runnable, the process waits for a later setup reload.

Set the name in **New bot**. It is permanent and appears only in the editor title when you edit the bot. To change gateways on a bot with history, create a new bot instead. Switch only one existing bot's harness per save, separately from changes to that bot's gateway or MCP credentials.

**Bots → Delete bot** retires the bot after you type its name and save at the root. It leaves the data on disk and reserves the name; it is not a data wipe.

After setup, check `/status` again. Changing an environment variable requires recreating the container. For an image update, back up first, then use `docker compose up -d --build` with the same project and volume. Check the bot again after startup.

## Advanced configuration

Outside Docker, the CLI selects `--config`, then `FIO_CONFIG`, then `./fio.yaml`. `FIO_DATA_DIR` defaults to `data` beside the configuration. Inside the supplied image, the defaults are `/data/fio.yaml` and `/data`.

[The example YAML](../fio.example.yaml) is a field reference and an [offline test fixture](setup-testing.md), not an installation template. Prefer `fio setup` for routine changes, including [headless team bots](tools.md#bot-teams). Edit the saved YAML only for advanced settings not exposed in setup, such as [private MCP OAuth hosts](tools.md#private-mcp-oauth-hosts). Back up before editing, avoid concurrent setup sessions, and keep secret values out of YAML. Restart the matching relay to apply direct file edits and check its logs for skipped bots.

## Backup and restore

The supplied Compose file mounts `fio_data` at `/data`. Keep the entire volume, not just `/data/fio.yaml`. It includes `fio.sqlite`, `bots/` (including memory and channel state), `credentials/`, `profiles/`, `home/`, `harnesses/`, optional `web.json` and any Executor CLI sign-ins under `executor-cli/`. Also protect any custom workspaces outside the volume and keep a separate secure record of runtime secrets. A YAML backup alone cannot restore a conversation or login.

1. Record the running revision and actual volume name. Stop the service with `docker compose stop fio` and close console sessions and other writers. Confirm the service is stopped.
2. Snapshot or archive the volume with your storage tooling, preserving ownership, permissions, hidden files and SQLite sidecars. Encrypt the backup and restrict access. Restart the original with `docker compose start fio` when the snapshot is complete. Never use `down -v` for an update.
3. Test recovery into an empty, isolated volume with outbound access disabled. Verify the configuration, workspace files and database integrity before starting a relay. Check that UID 1000 can access the restored files. Do not poll live credentials from a test copy.
4. For actual recovery, stop the old instance first. Review saved schedules and pending deliveries for stale work. Mount the restored volume at `/data`, restore runtime settings and start one instance at the recorded revision. Verify `/status` and a harmless prompt. A rollback of local state does not roll back remote actions.
