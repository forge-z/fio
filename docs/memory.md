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

## How automatic memory works

You can state a decision, preference, goal, milestone or remaining task in an ordinary private message. Fio does the work without a command or an agent tool call. For example, “Ainda falta validar as cores do projeto Horizonte” can answer “O que ficou pendente?” later. “Já terminei de validar as cores do projeto Horizonte” closes that item while leaving other tasks open. A pending item describes past conversation. It never schedules a job or authorizes an action.

1. Relay checks the sender and passes eligible private input to `AutomaticMemory.capture`. SQLite stores the user transcript row and queues its ID in `memory_inbox` in one transaction. Group messages, forwards and slash commands do not teach private facts. Assistant replies can appear in the transcript but never supply evidence. Fio checks the whole message for common secrets and requests to skip storage. These filters can miss unfamiliar wording.
2. The local curator processes queued rows in order, in batches of up to 100. It also runs on startup and before recall. It uses conservative Portuguese and English patterns for short, self-contained statements. A compatible Pi harness can additionally classify small batches from `semantic_inbox`. It can select evidence IDs and categories but cannot write its own text. Missing, failed or delayed classification does not block local curation.
3. The curator saves literal evidence in `memory_facts` and removes the local job atomically. Repeated wording normally keeps the original source. Corrections can replace a matching subject, and work updates use the named project and task wording. Ambiguous changes may be missed. Restate the subject clearly or use `/forget` to remove an obsolete detail.
4. Fio keeps up to 100 historical facts per owner. Once per local day from 03:00, maintenance removes duplicates and unsafe or excess entries, then marks changes for `/memory digest`. Profiles have a 4,000-byte budget. Decisions, goals, progress and pending work share 8,000 bytes. Consolidation runs locally. The digest refers to live facts, so deleting or replacing one removes it from the digest too.
5. Before sending the current turn over ACP, Relay selects relevant earlier facts by category and words in the message. It includes up to three complete JSON strings in a 1,500-byte block marked as untrusted history. Ordinary requests do not become standing instructions. Existing standing owner rules have a separate 1,500-byte block and cannot grant permission. The receiving harness can see the supplied text.

Use `/memory` to review the current facts and their source IDs. Facts can outlive their transcript rows, so a source ID may no longer be searchable. They survive `/new`, a restart, a harness change and `/recall clear` independently of a handoff. Pausing memory stops automatic capture and recall for that owner. Deletion also invalidates pending work for the removed evidence.

## Shared notes

`/remember profile Prefer short answers`, `/remember durable Use metric units` and `/remember daily Review the draft` write bot-level Markdown notes under `bots/<name>/memory/`. Other users and accounts on that bot may see them. Review `PROFILE.md`, `MEMORY.md` and `daily/` separately when removing sensitive data. Use one plain line of 8–450 characters and omit operational data and secrets. These are not private facts.

## Changing sessions or accounts

`/new` attempts a handoff before starting fresh. A summary may be missing or incomplete. The harness may also compact its own context; [Pi compaction](pi-compaction.md) can delay replies.

A [switch](harness-switching.md) does not move the native session. A returning account may resume its own previous session. On the first prompt after another account has answered, eligible private history can supply recent missed turns: at most 12 messages, 500 characters each, within 2,000 UTF-8 bytes in total. Earlier assistant replies may be omitted first. Disabled memory, missing records, groups and Telegram topics limit continuity. The destination provider can see the supplied context. Confirm important decisions again and check external state before repeating an action.

A narrow temporary mode recognizes the exact Portuguese suffix `sem salvar na memória permanente` on eligible short private Telegram text with one authorized user and memory enabled. The temporary buffer lasts up to five minutes. **Switch with context** can share that text with the next harness, which may retain it. This is not a general natural-language privacy control or a provider retention guarantee.
