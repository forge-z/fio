# Telegram

Create a dedicated bot with Telegram's BotFather. In [setup](../README.md#get-your-first-reply), use the bot token and a comma-separated list of **user IDs**, not usernames or group IDs. Start with just your own ID. The wizard requires an ID for a new Telegram gateway. If you manage YAML directly, an empty `allowed_user_ids` refuses everyone. In that case, message the running bot privately and inspect the rejected sender in your private logs. Verify the ID before adding it.

## Private chat commands

| Send                                                                              | Result                                                                                |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `/help`, `/status`                                                                | Show relay help or inspect the current session.                                       |
| `/stop`                                                                           | Cancel the current turn and drop queued messages. It cannot undo completed actions.   |
| `/new`                                                                            | Start another session with a handoff attempt, not a data wipe.                        |
| `/model`, `/thinking`                                                             | Pick a model or reasoning effort if advertised by the adapter.                        |
| `/model reset`                                                                    | Clear both chat overrides and end the session.                                        |
| `/harness`                                                                        | [Switch accounts](harness-switching.md) on a bot with exactly one authorized user.    |
| `/memory`, `/recall violet`, `/forget violet`, `/remember daily Review the draft` | Manage [private and shared memory](memory.md). The last command writes a shared note. |
| `/crons`                                                                          | Open [scheduling](crons.md) in an authorized private chat outside a topic.            |
| `/telemetry 24`                                                                   | Show [usage](telemetry.md) for this chat.                                             |

Use the newest approval card or reply with the displayed option number. Read the requested action and target before approving. If unsure, stop the turn. Not every tool or harness asks first. Forwarded text is not an approval or a command.

A group is not a private workspace. Do not put secrets or personal notes in a shared conversation. Private memory and scheduling controls are not group commands.
