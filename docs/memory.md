# What a bot remembers

A session is the harness's working conversation. Fio can also keep a private transcript, derive facts from eligible messages and store notes shared by a bot. Starting a session, pausing capture and deleting records have different effects.

## Private messages and facts

In an authorized direct conversation, automatic memory is scoped by bot, channel, chat and sender. It is not a group transcript. The searchable transcript is bounded to 2,000 messages and 90 days. Not every message qualifies, and facts are a selection, not a verbatim archive.

| Goal                     | Command                                                | Effect                                                                                              |
| ------------------------ | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| Inspect                  | `/memory status`, `/memory profile`, `/memory digest`  | Check capture or review derived information.                                                        |
| Find the source          | `/recall violet`, `/recall user violet`, `/recall #12` | Search retained messages or inspect a result by its actual ID.                                      |
| Pause or resume          | `/memory off`, `/memory on`                            | Pausing keeps existing records. It does not make a conversation invisible to the harness.           |
| Clear searchable history | `/recall clear`                                        | Removes transcript entries but keeps derived facts.                                                 |
| Remove private records   | `/forget violet`, `/forget all`                        | Delete matching or all automatic facts and transcript entries for this identity, even while paused. |

These controls do not erase provider records, native sessions, handoffs, shared files, delivery records or backups. Never use chat to transmit secrets.

## Shared notes

`/remember profile Prefer short answers`, `/remember durable Use metric units` and `/remember daily Review the draft` write bot-level Markdown notes under `bots/<name>/memory/`. Other users and accounts on that bot may see them. Review `PROFILE.md`, `MEMORY.md` and `daily/` separately when removing sensitive data. Use one plain line of 8–450 characters and omit operational data and secrets. These are not private facts.

## Changing sessions or accounts

`/new` attempts a handoff before starting fresh. A summary may be missing or incomplete. The harness may also compact its own context; [Pi compaction](pi-compaction.md) can delay replies.

A [switch](harness-switching.md) does not move the native session. A returning account may resume its own previous session. On the first prompt after another account has answered, eligible private history can supply recent missed turns: at most 12 messages, 500 characters each, within 2,000 UTF-8 bytes in total. Earlier assistant replies may be omitted first. Disabled memory, missing records, groups and Telegram topics limit continuity. The destination provider can see the supplied context. Confirm important decisions again and check external state before repeating an action.

A narrow temporary mode recognizes the exact Portuguese suffix `sem salvar na memória permanente` on eligible short private Telegram text with one authorized user and memory enabled. The temporary buffer lasts up to five minutes. **Switch with context** can share that text with the next harness, which may retain it. This is not a general natural-language privacy control or a provider retention guarantee.
