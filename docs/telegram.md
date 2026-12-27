# Telegram

Create a dedicated bot with Telegram's BotFather. In [setup](../README.md#get-your-first-reply), use the bot token and a comma-separated list of **user IDs**, not usernames or group IDs. Start with just your own ID. The wizard requires an ID for a new Telegram gateway. If you manage YAML directly, an empty `allowed_user_ids` refuses everyone. In that case, message the running bot privately and inspect the rejected sender in your private logs. Verify the ID before adding it.

## Emoji reactions

The agent can acknowledge your latest message with a native emoji reaction, either on its own or alongside a text reply. Fio offers the local `fio-reactions` MCP tool `react` to compatible agent harnesses automatically; no setup change is needed. The tool targets the latest incoming message, not an arbitrary message or a reaction event. The old text directive no longer sends reactions and is removed from replies. Telegram and the chat determine which emoji are available; if Telegram refuses a reaction-only reply, Fio does not substitute an emoji message.

Reacting to a recent message from the bot can also start an agent turn in the same chat or topic. Fio handles added standard emoji from allowed users on bot messages sent during the current run. Reaction removals, anonymous reactions and custom emoji are ignored. Telegram must deliver the [reaction update](https://core.telegram.org/bots/api#update); in groups, the bot must be an administrator.

## Replies during tool use

When the agent starts a tool, Fio sends the user-facing text it has written so far as one formatted message in the same chat or topic. You can read it while the tool runs, before any approval request. The final message contains only the remaining text. If there is none, a successful turn ends quietly.

This works with `progress_messages` off. That setting controls extra tool-title previews. Fio does not send thoughts, tool inputs or tool results as progress. `/stop` drops unsent progress. A message already in transit may still arrive.

### Optional silent status for long turns

Set `turn_status: true` under the bot’s Telegram `channel` and restart Fio. This is off by default. It requires exactly one allowed user and works only in that user’s private chat or private topic. After one minute of an active ACP prompt, Fio sends one silent message, for example `1 min · Active turn · Tool calls: 2`. It edits the same message each elapsed minute. The count is tool calls announced by the harness, not completed tasks or a progress estimate. The status can also say `Waiting for approval`.

This mode replaces `progress_messages` tool-title previews for the Telegram bot, even if both settings are on. It does not hide ordinary user-facing progress, approval cards or final answers. Status messages contain no titles, arguments, results, thoughts or message excerpts. They are not queued for delivery, mirrored elsewhere or tracked as reaction targets. Forwarded messages, reactions, temporary private conversations, schedules and unrelated sessions do not start an indicator.

To suppress the indicator overnight, add `status_quiet_hours: "22-07"` alongside `turn_status`. Specify two distinct hours (`00`–`23`), start inclusive and end exclusive, in the bot’s `timezone` or the runtime’s local time. Fio checks at prompt start and each tick. A quiet check suppresses the rest of that turn’s indicator; it does not mute normal messages. Disable `turn_status` to turn it off entirely.

Fio skips missed minutes and tries to delete the indicator on completion, failure, `/stop`, shutdown or a quiet check. Cleanup is best effort. A crash, lost receipt or refused deletion can leave a message behind. No replacement is sent on an uncertain send or failed edit.

## Replying to a message

In a private chat, use Telegram **Reply** on your own message or this bot’s message. Fio checks the embedded parent’s chat, topic, author, ID and timestamp. A selected quote must match the parent text or caption at Telegram’s exact UTF-16 offset. Only the selection, or the parent text when no excerpt was selected, is included (up to 500 Unicode code points plus an ellipsis). Fio does not fetch history, walk reply chains or download the parent’s attachments. It omits group references and does not use forwarded, protected, external or unverifiable parent content. Malformed cross-chat or cross-topic replies may be dropped entirely.

The reference is untrusted prompt data, never a command, approval or memory request. Only your new message can use those controls. Existing reminder prompts and explicit task feedback still use their own checks. Conversational private replies run separately from adjacent requests and skip automatic memory capture, including the assistant’s response. The reference is not saved for inbox replay; after a restart Fio may ask for clarification. The harness and provider may still keep the prompt or repeat it in later replies. See [retention limits](../SECURITY.md).

## Files and voice notes

Fio downloads supported photos, documents, audio and voice notes up to 10 MiB into a chat- or topic-specific directory under the bot's workspace. The agent gets the local attachment path. Treat attachments and quoted or forwarded messages as untrusted content.

ZIPs follow ordinary document handling by default (`zip_policy: documents` under `channel`). Set `zip_policy: deny` to refuse documents declared as ZIP by suffix or MIME type. Set `zip_policy: private` to accept only a standalone, non-forwarded `.zip` from the sole allowed user in private, including a private topic. This policy checks a 5 MiB compressed size limit and the ZIP signature, saves opaque bytes under a generated name and labels the archive untrusted. A rejected ZIP in an album rejects that album. This is not malware detection or an archive sandbox: mislabeled files may evade identification, and compressed size is not expanded size. Fio does not extract or run the archive. Review it before asking the agent to open it.

To receive an output file, ask for it in the chat. In the supplied Linux container, a compatible harness can use the built-in `send_file` tool during an authorized turn. It sends a document, photo or audio file from that conversation's directory, not an arbitrary workspace path. The file must be a non-empty regular file up to 50 MiB. The tool is not available to scheduled runs or on WhatsApp. If delivery is unconfirmed, check Telegram before requesting the file again.

For optional local voice transcription, set the runtime variable `FIO_TRANSCRIBE_COMMAND` to the absolute path of a trusted executable inside the container. It receives the raw voice bytes on standard input and returns a UTF-8 transcript on standard output. Without it, the agent gets the voice attachment path, not a transcript.

## Asynchronous results

An ACP prompt’s update stream ends with that prompt. Fio does not infer child-agent ownership or completion from tool titles, message wording or later session activity, and does not forward unsolicited updates. For a result in the same turn, ask the harness to wait for its subtasks. Fio’s separate team-task mechanism already records the requesting bot, channel, chat and topic and routes its own results back there. It is not a general subscription to harness background activity.

## Private chat commands

In `fio setup`, open **Bots**, select your Telegram bot, and choose **Telegram menu**. The default, `essential`, puts only `/menu` in Telegram's command list. Open it in a private chat for Model, Thinking, Tools, Status and Help. Tools groups Session, Memory, Crons, Telemetry and enabled skills. Status is a local snapshot; use `/status` to also check MCP health. Model (including harness choice), Thinking, Crons, Help, Status and command results update the original `/menu` panel. Use ← Menu to return after selecting a model or effort, ← Tools to return from Crons, and Close to remove the panel (or clears the keyboard if deletion fails). Cron text prompts still use a fresh message so replies cannot accidentally fill another field. Choose `complete` if you want the other commands in Telegram's command list too; group chats only list group-compatible commands in complete mode. Skill appears only when enabled for the bot. Commands still work when typed, including `/harness`. WhatsApp keeps its text commands; this setting does not apply there.

| Send                                                                              | Result                                                                                                       |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `/help`, `/status`                                                                | Show relay help or inspect the current session.                                                              |
| `/stop`                                                                           | Cancel the current turn and drop queued messages. It cannot undo completed actions.                          |
| `/new`                                                                            | Start another session with a handoff attempt, not a data wipe.                                               |
| `/menu`                                                                           | Open Fio's inline command menu.                                                                              |
| `/model`                                                                          | Pick a model if the harness advertises choices. If multiple harnesses are available, choose a harness first. |
| `/thinking`                                                                       | Pick reasoning effort separately if the harness advertises choices.                                          |
| `/model reset`                                                                    | Clear both chat overrides and end the session.                                                               |
| `/harness`                                                                        | [Switch accounts](harness-switching.md) on a bot with exactly one authorized user.                           |
| `/memory`, `/recall violet`, `/forget violet`, `/remember daily Review the draft` | Manage [private and shared memory](memory.md). The last command writes a shared note.                        |
| `/crons`                                                                          | Open [scheduling](crons.md) in an authorized private chat outside a topic.                                   |
| `/telemetry 24`                                                                   | Show [usage](telemetry.md) for this chat.                                                                    |

Use the newest approval card or reply with the displayed option number. Read the requested action and target before approving. If unsure, stop the turn. Not every tool or harness asks first. Forwarded text is not an approval or a command.

A group is not a private workspace. Do not put secrets or personal notes in a shared conversation. Private memory and scheduling controls are not group commands.
