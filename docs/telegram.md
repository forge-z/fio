# Telegram

Create a dedicated bot with Telegram's BotFather. In [setup](../README.md#get-your-first-reply), use the bot token and a comma-separated list of **user IDs**, not usernames or group IDs. Start with just your own ID. The wizard requires an ID for a new Telegram gateway. If you manage YAML directly, an empty `allowed_user_ids` refuses everyone. In that case, message the running bot privately and inspect the rejected sender in your private logs. Verify the ID before adding it.

## Emoji reactions

The agent can acknowledge your latest message with a native emoji reaction, either on its own or alongside a text reply. Fio offers the local `fio-reactions` MCP tool `react` to compatible agent harnesses automatically; no setup change is needed. The tool targets the latest incoming message, not an arbitrary message or a reaction event. The old text directive no longer sends reactions and is removed from replies. Telegram and the chat determine which emoji are available; if Telegram refuses a reaction-only reply, Fio does not substitute an emoji message.

Reacting to a recent message from the bot can also start an agent turn in the same chat or topic. Fio handles added standard emoji from allowed users on bot messages sent during the current run. Reaction removals, anonymous reactions and custom emoji are ignored. Telegram must deliver the [reaction update](https://core.telegram.org/bots/api#update); in groups, the bot must be an administrator.

## Replies during tool use

When the agent starts a tool, Fio sends the user-facing text it has written so far as one formatted message in the same chat or topic. You can read it while the tool runs, before any approval request. The final message contains only the remaining text. If there is none, a successful turn ends quietly.

This works with `progress_messages` off. That setting controls extra tool-title previews. Fio does not send thoughts, tool inputs or tool results as progress. `/stop` drops unsent progress. A message already in transit may still arrive.

## Files and voice notes

Fio downloads supported photos, documents, audio and voice notes up to 10 MiB into a chat- or topic-specific directory under the bot's workspace. The agent gets the local attachment path. Treat attachments and quoted or forwarded messages as untrusted content.

To receive an output file, ask for it in the chat. In the supplied Linux container, a compatible harness can use the built-in `send_file` tool during an authorized turn. It sends a document, photo or audio file from that conversation's directory, not an arbitrary workspace path. The file must be a non-empty regular file up to 50 MiB. The tool is not available to scheduled runs or on WhatsApp. If delivery is unconfirmed, check Telegram before requesting the file again.

For optional local voice transcription, set the runtime variable `FIO_TRANSCRIBE_COMMAND` to the absolute path of a trusted executable inside the container. It receives the raw voice bytes on standard input and returns a UTF-8 transcript on standard output. Without it, the agent gets the voice attachment path, not a transcript.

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
