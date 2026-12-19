# Reminders and scheduled agent tasks

For WhatsApp, use the [text commands](#whatsapp-text-commands) below.

## Telegram menu

Open `/crons` in an authorized **private Telegram chat outside a topic**. Choose a task type, select a delay or recurring time, use Telegram's **Reply** on the prompt and review the destination, schedule and text before confirming. Reopen `/crons` for a fresh menu if a button expires.

- **Create reminder** sends literal text without asking the model. For example, `/crons once 10 Check the draft` schedules a reminder ten minutes from now. Even the word `NOTHING` is delivered literally.
- **Create agent task** runs instructions in a fresh session with the bot's workspace and available tools. Example: “Read briefing.txt. Report unresolved items or confirm that you found none.” Ensure the file exists and the account can read it first. Do not assume the current chat is available.

Smart Cron runs, including previews and **Run now**, automatically allow ACP permission requests across harnesses when the request offers an allow option. Antigravity, Codex and Claude Code use a supported automatic approval mode when available, independently of interactive chat settings. OpenCode and Pi with MCP keep their existing harness modes. Harness, sandbox and tool restrictions can still block actions. Only schedule instructions you trust: approved tools can run commands, modify files and change external data without asking you.

### Preview and repeated reports

Select a task and choose **Preview**. Reminders show the literal text immediately. For agent tasks, **Confirm preview** runs the agent with real tools that can change external data. The result appears only in this chat and may be truncated. Preview leaves history, delivery tracking and the next run unchanged. If a scheduled run becomes due during Preview, it can still run afterward and repeat side effects.

For Telegram monitoring tasks, put `[monitor]` alone on the first line of the prompt. The agent is instructed to start routine reports with `[routine]` on a separate line. Fio removes that marker and skips a repeat only when the same task in the same chat previously delivered the identical report with a Telegram receipt. **History** shows these skips as **Duplicate**. Alerts, changed reports, errors and **Run now** break the sequence. Classification depends on the agent following the instructions. Leave off `[monitor]` when every report matters.

## Check the schedule

Use `/crons list` to find the ID and next time (UTC). `/crons cron Europe/Lisbon 0 9 * * MON-FRI | Review the draft` creates a weekday reminder at 09:00 Lisbon time. An explicit bot `timezone` overrides the process zone for new recurring reminders without a supplied zone. Changing the default does not rewrite saved schedules. To cancel, use `/crons cancel 1` only if the listed ID is `1`.

### Owner corrections

In the authorized private Telegram chat, open a Smart Cron in `/crons` or use `/crons correction <id>` to see its current correction, including the source run ID and when that run was queued. To clear it, choose **Remove correction…** and confirm, or use `/crons remove-correction <id>`. You can also review and remove corrections in **fio setup → Smart Cron corrections**. Setup removes the correction as soon as you confirm; it does not write configuration or require a restart.

Removal leaves the schedule and its run history intact. A correction saved before `/memory off` is paused, but can still be removed without turning memory back on. A correction for an older version of the task prompt is not shown as current.

## WhatsApp text commands

Read the [owner restrictions and live compatibility warning](whatsapp-agent.md#chat-controls) first. The relay scopes schedules to the bot, agent key and private owner. Changing keys does not transfer jobs, even for the same chat ID. A Telegram schedule is not a WhatsApp schedule.

- `/crons` or `/crons list` shows only schedules in this chat, or `No schedules in this chat.` Each entry shows its ID, a short preview and the next time in the schedule’s timezone (the bot’s timezone for one-off reminders and tasks). Paused entries show their stored time, not a promised delivery. Use `/crons help` for syntax. The `once`, `cron` and `cancel` reminder examples above also apply here.
- `/crons agent once 10 Summarize briefing.txt` schedules a model task after ten minutes. `/crons agent cron UTC 0 9 * * * | Summarize briefing.txt` schedules it daily. Confirm workspace access first.
- Replace `<id>` with a listed ID. Use `/crons pause <id>`, `/crons resume <id>`, `/crons edit <id> <text>` or `/crons time <id> <minutes>`. The last command sets a one-time delay, not a new recurring interval.
- `/crons run <id>` queues a run. `/crons history` shows recent agent runs; `/crons history <id>` checks a specific schedule. Queued work may still run after cancellation.

## Why no message arrived

Check **History** in the Telegram menu or `/crons history <id>` on WhatsApp. When there is nothing to report, the agent can end its turn with exactly `NOTHING`. Fio records a `silent` run in History without sending a message or flagging it in `fio doctor`. Progress alone and empty replies do not count as silent outcomes.

Smart Cron tasks have 15 minutes by default, including harness startup and tool setup. To change a bot's default for all of its Smart Crons or override a single task, use interactive **fio setup → Smart Cron timeouts**, enter the bot name or schedule ID, then enter a whole number of minutes (1–1440) or `default`. Press `s` in the section and again at the root to save and restart. Setup writes `smart_cron_timeout_minutes: 30` for a bot-wide default, `smart_cron_timeout_minutes: { 7: 30 }` for a per-task override, or `smart_cron_timeout_minutes: { default: 30, 7: 45 }` when combining both under the bot in `fio.yaml`. The setting applies when Fio starts a run or preview. A timeout appears in History and `fio doctor`, with the last observed tool kind and elapsed time when the harness supplied start updates. Doctor also lists runs that remain in progress past their deadline and safe failure causes for recent runs. It can't recover details that older runs didn't record.

When the agent finishes its turn with a report rather than `NOTHING`, Fio records it as `succeeded` and sends it even if an intermediate tool call failed. If the response contains credentials, Fio sends a notice in place of the response. Explicit permission denials reported by a tool or harness, a crash, a timeout, an incomplete turn, an empty response, or a repeated prompt are recorded as `failed`, with the reason in History. A shutdown during a run is recorded as `uncertain`. Older `unverified` runs are still visible in History.

History shows the run outcome separately from whether its message was delivered. A completed tool call alone cannot confirm an external change. Check the destination before using **Run now** because a second run can repeat side effects.

When a Smart Cron delivery is confirmed in a private Telegram or WhatsApp chat, Fio records it in the chat's transcript. The next interactive turn gets up to three new deliveries from the past 24 hours as context, so you can follow up without copying the report. Deliveries follow the usual transcript privacy controls, including `/memory off` and `/recall clear`.
