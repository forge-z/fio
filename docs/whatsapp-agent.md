# WhatsApp Agent Platform

Fio uses the official **WhatsApp Agent Platform** interface, not a linked-device session, a QR login or a Business Cloud API token. This is a conversation with the account that created the agent, not a way to message contacts or groups. Do not assume end-to-end confidentiality: Meta and your model provider process content.

## Connect and pair

1. Look for **Settings → Agents** in WhatsApp. If unavailable, use [Telegram](telegram.md). Create an agent, open its chat and copy the API key from chat information.
2. In [setup](../README.md#get-your-first-reply), choose **Gateway → WhatsApp Agent Platform**. Enter the key only at the hidden prompt. Use one poller per key. No inbound webhook is needed.
3. Wait for the relay to start, then send a **new** message in the creator's chat. On first use of a key Fio skips prior history and messages without a usable timestamp.

The YAML channel type is `whatsapp_agent`. With `allowed_users: []`, Fio uses the saved owner or pairs with the first admitted sender. To restrict admission explicitly, use the opaque `user:` identifier from the saved owner, not a phone number. Protect `bots/<name>/whatsapp-agent/state.json` under the data directory: it holds pairing and polling state. Do not delete it to fix a login problem.

## Chat controls

> **Live compatibility is not confirmed.** These controls describe the relay code and [mock tests](../test/wa-parity.test.ts). Live behavior has differed and is under investigation. Start with `/help` and `/status`. If you get an ordinary model answer instead of relay help, stop. Do not send approval codes or retry changes. Check the running revision, gateway and owner in the [service logs](operations.md#diagnose-a-missing-reply) without sharing credentials.

Use plain text in the private owner's chat. Controls require either the paired owner with an empty allowlist or the sole explicitly allowed `user:` ID. A multi-user allowlist does not enable these controls. There are no Telegram buttons. Use the displayed values, not list positions.

| Send                                          | Expected relay behavior                                                                                                                                   |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/start`, `/help`, `/status`                  | Show commands or session status.                                                                                                                          |
| `/stop`, `/new`                               | Cancel current and queued work, or start a new session. Neither reverses external actions.                                                                |
| `/model`, `/thinking`                         | List adapter choices. Send `/model <id>` or `/thinking <id>` using a listed value. `/model reset` clears both overrides and ends the session.             |
| `/harness list`, `/harness current`           | Inspect [available accounts](harness-switching.md) or the active one. `/harness` also lists choices.                                                      |
| `/approve <code> <number>`                    | Answer only the current pending approval. Review the action first. A bare number or expired code is not enough. Use `/stop` if unsure.                    |
| `/crons`                                      | List [schedules](crons.md#whatsapp-text-commands). Use `/crons help` for syntax.                                                                          |
| `/telemetry 24`                               | Inspect [chat usage](telemetry.md).                                                                                                                       |
| `/memory`, `/recall violet`, `/forget violet` | Inspect or manage [private records](memory.md). `/remember daily Review the draft` writes a **bot-wide** note. Telegram temporary context is unavailable. |

To switch, wait until the bot is idle and send `/harness use <name>` with the listed selector. Review the destination. Send `/harness confirm <code>` within **60 seconds** or `/harness cancel`. An intervening message can invalidate the request. This code is not a tool approval. Check `/harness current` before trying again.

Images, stickers and audio depend on adapter support. Do not rely on video or document input.

## Emoji reactions

You can respond by reacting to a recent message from the bot. Fio passes the emoji and a short excerpt of the bot message to the agent if it sent that message during the current run. Removing a reaction does not start a turn. Meta's WhatsApp Agent Platform supports receiving reactions but not sending them, so replies from the bot use the existing message types.

## Replies during tool use

When the agent starts a tool, Fio sends the user-facing text accumulated since the previous tool call. This lets you see progress while the tool runs, before any approval request. Only new text follows at the end of a successful turn. Each message counts toward the send budget. Leave `progress_messages` off to skip additional tool-title previews.

## Message formatting

Replies are standalone messages. Fio does not request a quote of your previous message. It adapts common Markdown in agent replies (including scheduled results) to WhatsApp text, with visible link destinations and code blocks. Menus and literal reminders skip conversion. Fenced code takes precedence over nested quote formatting. The app controls final rendering. Long messages are split at 4096 UTF-16 units.

Review the entire approval, including any continuation messages. Fio shows the title supplied by the agent, not a reconstruction of the underlying tool input. Titles containing a code fence or hidden display controls are shown as escaped JSON. Agent code containing a literal triple backtick uses the same labeled JSON fallback because WhatsApp cannot nest code fences.

## Connection and delivery

`fio check-whatsapp --bot desk` contacts the platform using the configured key. It is **not** an offline validator. A conflict can indicate another poller, not a confirmed login. Setup refuses to replace a WhatsApp token once the bot has history. Create a new bot for a different agent. Do not assume a new key inherits schedules. For rate limits, wait rather than starting a second instance.

A timeout after sending can mean the message already arrived. Fio does not retry an uncertain agent reply, progress block or approval, even with `retry_ambiguous_sends` enabled. The default `false` also protects other sends. Check the conversation before repeating a request with side effects. The [adapter](../src/channels/whatsapp-agent-api.ts) and [mock HTTP tests](../test/whatsapp-agent.test.ts) describe Fio's expected API shape, not a guarantee of live compatibility.
