# What a bot remembers

A session is the harness's working conversation. Fio can also keep a private transcript, derive facts from eligible messages and store notes shared by a bot. Starting a session, pausing capture and deleting records have different effects.

## Private messages and facts

In an authorized direct conversation, automatic memory is scoped by bot, channel, chat and sender. It is not a group transcript. The searchable transcript is bounded to 2,000 messages and 90 days. Not every message qualifies, and facts are a selection, not a verbatim archive.

| Goal                     | Command                                                | Effect                                                                                                                                                                                    |
| ------------------------ | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inspect                  | `/memory status`, `/memory profile`, `/memory digest`  | Check capture or review derived information.                                                                                                                                              |
| Find the source          | `/recall violet`, `/recall user violet`, `/recall #12` | Search retained messages or inspect a result by its actual ID.                                                                                                                            |
| Pause or resume          | `/memory off`, `/memory on`                            | Pausing keeps existing records. It does not make a conversation invisible to the harness.                                                                                                 |
| Clear searchable history | `/recall clear`                                        | Removes transcript entries but keeps derived facts.                                                                                                                                       |
| Remove private records   | `/forget violet`, `/forget all`                        | Delete matching or all automatic facts, manual decisions (including history) and transcripts for this identity, plus recorded handoff summaries for this bot and chat, even while paused. |

`/memory` and `/memory status` show transcript capture, local fact extraction and optional model review separately. “No automatic facts” does not mean capture is off. Try sending a fresh, non-forwarded message like “Prefiro café sem açúcar.” in the bot's private chat. Fio can learn that preference without the agent writing a file or calling a tool. `/recall user café` checks the transcript independently.

`/recall #12` shows the selected message with its nearest retained predecessor and successor in the same private transcript. Run the displayed Previous or Next command to move the selection. Add `--since 2026-12-10` (inclusive) or `--until 2026-12-12` (exclusive), or both, after the ID or search words. Dates start at midnight UTC; use a UTC timestamp such as `2026-12-12T09:30:00Z` for a time within a day. Navigation keeps those filters, and an unavailable or out-of-range ID shows no context.

For handoffs, `/forget <words>` matches the summary text and removes both the database record and its Markdown file. `/forget all` removes all recorded handoffs in the requesting chat, including expired ones. `/recall clear` and `/memory off` do not erase handoffs. These controls do not erase provider records, native sessions, shared notes, delivery records or backups. Never use chat to transmit secrets.

## Private decision records

Use `/memory decision` in your authorized private chat for an explicit record of **what you chose and why**. This is separate from decisions Fio can infer as automatic facts from ordinary conversation. The commands run locally. They do not ask the model, change the capture setting or create rules, permissions or tasks. A lookup returns the record to **you**, not to the agent. Fio never adds these records to automatic recall, reviews, shared notes, cron prompts or MCP tools.

Send each command as its own plain text, outside topics, without attachments, a reply, a forward or a blockquote. For example:

```text
/memory decision add cover Choose the blue cover | High contrast | Silver | Print trial
/memory decision list contrast
/memory decision get cover
```

`add` saves immediately. Use a key of 1–36 lowercase ASCII letters, digits, hyphens or underscores, starting with a letter or digit. Separate the four required fields with `|`: choice (160), rationale (200), rejected alternatives (120; write `None` if needed), evidence or source label (120). Limits are UTF-16 units. Use a single line without backticks, angle brackets or extra pipes. Evidence is your claim; Fio does not verify or fetch it. Privacy filters can refuse sensitive content but cannot detect every secret.

Use `/memory decision` before each of these commands. Replace `KEY` with the key, `REV` with its current revision from `list` or `get`, and `OLD` with a previous revision from `history`:

- `list [words]` searches current keys and fields, including archived records. `get KEY` shows the current active record. `get KEY REV` inspects a particular saved version, including an archived one.
- `edit KEY REV choice | rationale | rejected | evidence` replaces all four fields. `archive KEY REV` hides the body from ordinary `get`; `unarchive KEY REV` makes it visible again.
- `history KEY` lists timestamps and revisions, newest first. Check `get KEY OLD` before `restore KEY REV OLD`, which copies that version, including its archive state, into a new current revision.
- `delete KEY REV` permanently removes the decision and all its history. An unchanged save does not create a new revision. Stale revisions cannot change or delete the record. If a command reports a conflict, inspect the current version first.

Fio stores up to 24 records per bot, channel, private chat and sender, including archived records. Each keeps the current version and up to three previous versions in SQLite. There is no automatic eviction of keys. All users of the same bot's local console share its console identity. These are [logical boundaries](../SECURITY.md), not encryption or isolation from the operator.

`/memory off` pauses decision commands too. To resume, use a standalone `/memory on`; this also resumes automatic capture and any configured model review. `/recall clear` keeps decisions. **Even while paused**, `/forget words` deletes an entire decision if the key or any retained version matches, and `/forget all` clears every decision in scope. These broader commands also affect other records as described above. Deletion does not erase channel messages, delivery records or backups. Fio skips recognizable forwarded decision commands and replies, reactions to them and their automatic reply quotes. Do not paste private text into an ordinary message: it can reach the agent.

## Correct a recurring Telegram task

In the authorized private chat, use Telegram’s **Reply** on the first message of a delivered [agent task](crons.md) result. Write a short line such as “Next time, put rainfall first.” or “Na próxima vez, comece pela chuva.” Fio confirms the task number when it saves the correction. Each accepted correction replaces the previous one for that task.

Future runs of the same task with the same prompt receive the correction as untrusted history. Fio keeps it out of the general profile and transcript. It checks the original delivery and applies the usual privacy filters locally. Use `/memory off` to pause saving and recall, `/forget rainfall` to remove matching feedback, or `/forget all` to erase all private memory for this identity.

## How automatic memory works

You can state a decision, preference, goal, milestone or remaining task in an ordinary private message. Fio does the work without a command or an agent tool call. For example, “Ainda falta validar as cores do projeto Horizonte” can answer “O que ficou pendente?” later. “Já terminei de validar as cores do projeto Horizonte” closes that item while leaving other tasks open. A pending item describes past conversation. It never schedules a job or authorizes an action.

1. Relay checks the sender and passes eligible private input to `AutomaticMemory.capture`. SQLite stores the user transcript row and queues its ID in `memory_inbox` in one transaction. Group messages, forwards and slash commands do not teach private facts. Assistant replies can appear in the transcript but never supply evidence. Fio checks the whole message for common secrets and requests to skip storage. These filters can miss unfamiliar wording.
2. The local curator processes queued rows in order, in batches of up to 100. It also runs on startup and before recall. It uses conservative Portuguese and English patterns for short, self-contained statements. A compatible Codex, Claude or Pi harness can additionally classify small batches from `semantic_inbox` (see [Model review](#model-review-isolation-and-cost)). It can select evidence IDs, categories and exact spans or complete turns for procedures. Fio reconstructs stored wording from the owner's evidence. Missing, failed or delayed classification does not block local curation. Both paths use the same lifecycle and keep the existing precedence when both apply to the same message.
3. The curator ignores unsuitable or repeated evidence, stores a new fact, replaces a matching revision, or closes a revision that no longer applies (for example, a completed task's pending item). Replacement and closure require the exact active revision; a stale target changes nothing. These operations retain inactive revisions, whereas `/forget` deletes them. Ambiguous changes may be missed; restate the subject clearly or use `/forget` to remove an obsolete detail.
4. Fio keeps up to 100 active historical facts per owner. Once per local day from 03:00, maintenance closes duplicate, unsafe or excess entries, then marks changes for `/memory digest`. Profiles have a 4,000-byte budget. Decisions, goals, progress and pending work share 8,000 bytes. Consolidation runs locally. The digest refers only to active facts.
5. Before sending the current turn over ACP, Relay selects relevant active facts in the owner's scope by project, category and words in the message. If an explicit memory request has no relevant active fact or procedure, Fio tells the harness that recall abstained, so it should not guess. Recall includes up to three complete JSON strings in a 1,500-byte block marked as untrusted history. Ordinary requests do not become standing instructions. Existing standing owner rules have a separate 1,500-byte block and cannot grant permission. The receiving harness can see the supplied text.
6. In an eligible private conversation outside Telegram topics, Relay also looks for relevant transcript text from before the current turn. It matches multi-digit references as whole numbers. For other queries, it looks for strong word overlap only if no curated fact matches. Automatic excerpts skip source messages with only inactive facts; `/recall` can still find their retained transcript entries. Up to three excerpts fit in a separate 1,500-byte untrusted-history block. This works after a restart on the same data directory, respects pause and deletion, and does not retain tool calls or results.

## Learned procedures

When the owner describes how they recurrently carry out a named task, for example “O ritual do briefing Worker tem duas etapas. Abrimos pelos desvios. Fechamos com os responsáveis.”, the model review can learn it as a procedure without any request to save it. There is no keyword or phrase that triggers this, and Fio adds no topic patterns for it.

- **Model decides meaning, Fio decides the rest.** For one self-contained message the review answers with `{"id","kind":"procedure","trigger":[start,end],"steps":[[start,end],...],"replaces"?}`: UTF-16 offsets into that input's own text, never text. Fio rejects the whole batch if any offset is fractional or out of range, splits a surrogate pair or a word, if the trigger is not 3–64 bytes, if there are not 1–5 ordered non-overlapping steps that each start and end at a sentence or line boundary, if the serialized body exceeds 640 bytes, or if any other field appears. The owner's original message is the only stored copy, in the same `memory_facts` table with `kind='procedure'`; a `meta` JSON column holds the offsets and a bounded use counter.
- **One active version per lineage.** The host generates the lineage key from the first source ID. A correction must point at a procedure the review was shown for the same owner and named project. Fio deactivates that revision and inserts its replacement together, only if the targeted revision is still active and older. A stale target, a second correction of the same version, a crossed project, or a new procedure whose trigger words or text equal an active one abstains instead of creating a copy. A procedure never becomes an owner instruction, and a message already claimed by the local curator is never also stored as a procedure.
- **Bounded catalog.** At most 16 active procedures and 8 KiB of their text per owner, also counted in the active 100-fact limit. Over the limit Fio closes the least recently used, then the oldest, but never a procedure or correction learned in that same review; a correction keeps its lineage's use count. `/memory` lists the active catalog under **Procedures** (trigger, steps, source ID); `/memory profile` does not.
- **Learning across turns.** Fio keeps up to seven recent private owner message IDs and failure flags in RAM. A failed tool or owner report of a failed attempt, one to five corrected steps in separate messages, then explicit owner confirmation can teach a reusable task. English and Portuguese feedback checks are conservative and can miss other wording. A successful ACP turn alone is insufficient. The reviewer must identify the failed attempt, copy a task name from it, and select all intervening corrected turns in order. Fio checks the source rows again at commit and stores just the name and complete corrected steps with the confirmation as source. Assistant text and tool output never supply steps. Newer input invalidates an outstanding episode. Pausing, forgetting, clearing history, changing harnesses, restarting or issuing `/new` drops unfinished evidence.
- **Selecting a procedure.** Codex and Claude can match a paraphrase even with no shared words. A separate read-only call sees the eligible request and earlier task names for this owner. It returns one ID or abstains on ambiguous, negated or unrelated requests. Fio resolves the active version again before including one untrusted JSON body in the 1,500-byte notes budget. Models can miss a match or choose poorly. Invalid, stale or timed-out replies add no procedure. This lookup can add up to ten seconds before ACP, with a separate cap of 24 calls per bot per rolling day. Pi and configurations without a selector retain local whole-trigger matching. Ordinary historical facts still use local retrieval.
- **Learning from use without trusting the model.** Relay keeps in RAM only which procedure a turn received and counters of tool calls, failed tool calls and refused or unanswered permissions. Only a turn that ends with `end_turn` and no failure or refusal marks the procedure as used; that is exposure, not proof it helped, and it does not wait for delivery confirmation. The next review for that owner sees the procedure first with `"use":{"tools":n}`, so a spontaneous correction such as “Mudamos o ritual do briefing Worker. Abrimos com os responsáveis.” replaces the version the owner just saw. `/new`, `/memory off` and `/forget` drop that pending signal. Arguments, tool output, assistant text and logs are never used as evidence. Scheduled tasks neither receive procedure bodies nor generate signals.

## Model review: isolation and cost

Review runs in the background. Relay never waits for it to answer the owner. In `fio setup` → **Bots** → **Edit bot** → **Model review**, choose:

- **Auto** (default): use a supported chat adapter configured as an absolute executable without arguments, with its matching CLI installed beside it. Both must be outside the workspace.
- **Installed CLI**: enter the absolute path to a trusted, locally installed `codex`, `claude` or `pi` executable outside the workspace. This works with `npx` and other chat launchers without changing the chat harness. Fio never runs or installs a package through the chat launcher for review. The review CLI uses its own default model and effort and the compatible profile or credentials described below. Select this only if that provider may receive eligible private messages from this bot.
- **Off**: disable model review for this bot, without disabling the transcript or local fact extraction.

Save at each level and apply the changes. `fio doctor` lists model-review configuration for each bot. Each call uses a temporary working directory and stdin. No ACP session, shared memory server, persona or provider fallback participates.

| Adapter            | Review CLI | Isolation and limitations                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------ | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `codex-acp`        | `codex`    | Ephemeral read-only execution with `--ignore-user-config`, no project documents, approvals, permission requests, shell, plugins, search or MCP. The CLI uses its own login profile. A `CODEX_HOME` pointing at `HOME`, a profile `config.toml`, global `AGENTS.md`, `AGENTS.override.md` or unsupported provider override disables review rather than risk sending evidence to the wrong endpoint. |
| `claude-agent-acp` | `claude`   | Bare mode, temporary configuration, empty tools and strict empty MCP configuration, no permission prompts or saved sessions. Bare mode requires a configured and resolved Anthropic key; unsupported effort or custom provider routing disables review. Fio never falls back to a normal interactive invocation.                                                                                   |
| `pi-acp`           | `pi`       | Existing filtered profile and print mode with tools, extensions, skills, prompt templates, context files and sessions disabled.                                                                                                                                                                                                                                                                    |

Codex review and procedure selection require profile login. The preset's optional `${OPENAI_API_KEY}` placeholder is allowed only when the resolved environment omits `OPENAI_API_KEY`. Any other key configuration or resolved key disables both features. An explicit `CODEX_HOME` must resolve to a nonblank path. Only an omitted `CODEX_HOME` permits the default `HOME/.codex` profile.

Codex and Claude must emit a completed text-only event stream. Tool activity, unexpected events, unsupported flags, authentication failure, timeout or excessive output discard the result. These controls rely on trusted installed CLIs honoring their flags. Fio does not provide OS-level isolation. `/memory status` reports runner availability and limits. It does not probe login or CLI features.

- At most one call per batch, 24 calls per bot in any rolling 24 hours (failures, timeouts and crashes included, never retried), 15 seconds apart, up to 6 queued messages and 3,000 bytes of new evidence, an optional episode of up to 3,000 bytes, an 8,000-byte prompt, 8,000 bytes of accepted output and a 15-second abort.
- The prompt is serialized before anything is consumed. An oversized batch shrinks and leaves the rest queued; a single message that can never fit is dropped without spending a call. Each owner keeps at most 24 queued messages (the newest), and owners alternate.
- Ordinary review inputs need at least 10 bytes and two words by Unicode segmentation. A short confirmation can complete an episode. All evidence must pass privacy filters.
- `/memory` and `/memory status` show reviewer availability and any failure from this chat's latest review attempt. Fio reports a short reason, not raw CLI diagnostics. Outcomes reset on restart or a harness change. The budget and queue are shared by every private chat of the bot, so Fio reports no usage or outcomes from other owners.
- Byte limits do not cap provider tokens or price. Both review and selection can incur provider charges.

### Checking automatic memory

Run the focused offline regressions from the repository root with an external temporary directory.

```sh
TMPDIR=/tmp node --import tsx --test test/memory-harness.test.ts test/memory-review-relay.test.ts
TMPDIR=/tmp node --import tsx --test --test-name-pattern=multi-turn test/memory-learning.test.ts
TMPDIR=/tmp node --import tsx --test --test-name-pattern="meaning recall" test/memory-learning.test.ts
TMPDIR=/tmp node --import tsx --test test/memory-procedure.test.ts test/memory-procedure-e2e.test.ts test/memory-queue.test.ts test/memory-semantic.test.ts
npm run check
```

For an optional live proof, use a dedicated signed-in Codex CLI profile without global instructions or integrations with `codex-acp` and `codex` on PATH. The script links those executables into a disposable bin directory. The adapter must support `gpt-6.3-astra` and `high` effort. Inspect the script before opting in. It makes real, potentially billable Codex requests.

```sh
TMPDIR=/tmp FIO_LIVE_MEMORY_CODEX=1 node --import tsx test/smoke/memory-codex-live.ts
```

The script uses a simulated private Telegram channel, real Relay and ACP calls, synthetic owner turns, a random label and a disposable SQLite database. It checks the learned row, clears history, ends sessions without a handoff, closes and reopens the database, and checks for a new ACP session. After switching the harness binding (same Codex login), a disjoint request must produce the label in the learned procedure block, model response and delivered answer. Two synthetic distractors are inserted only after learning. Unrelated and negated requests must produce explicit empty selections; another owner, pause and deletion must also omit the marker. The script advances a synthetic clock for batching and removes the temporary directory on exit. It never reads or copies credential files. The CLI and provider may retain their own records. Model decisions, CLI compatibility and deadlines can cause a failed run.

## Operator persona (SOUL)

An operator can give a bot a fixed persona with `soul: <name>` in its config. Fio reads `<data_dir>/souls/<name>.md` once when the bot starts: a regular UTF-8 file of at most 2,048 bytes without control characters, opened without following links, owned by the Fio user or root and not group or world writable, under a root that is not a link, not inside the agent workspace or the shared memory directory, and without a world-writable non-sticky ancestor. If a configured soul is invalid or missing, that bot does not start. The snapshot is added to every conversation prompt and scheduled task prompt as a single block after the bot name. It is never sent to the memory review, and nothing in chat, memory or MCP writes it. The name is a file name, never a path. Do not put secrets in it.

ACP has no system role here, so the persona is guidance to the model, not an access control. The snapshot only protects the current run: if the harness runs as the same user, it may be able to edit the file, the config or the database before the next start. For a real boundary, mount `souls/`, the config and the database read-only for the harness, or run the harness under another user.

Use `/memory` to review the current facts and their source IDs. Facts can outlive their transcript rows, so a source ID may no longer be searchable. They survive `/new`, a restart, a harness change and `/recall clear` independently of a handoff. Pausing memory stops automatic capture and recall for that owner. Deletion also invalidates pending work for the removed evidence.

## Shared notes

`/remember profile Prefer short answers`, `/remember durable Use metric units` and `/remember daily Review the draft` write bot-level Markdown notes under `bots/<name>/memory/`. Other users and accounts on that bot may see them. Review `PROFILE.md`, `MEMORY.md` and `daily/` separately when removing sensitive data. Use one plain line of 8–450 characters and omit operational data and secrets. These are not private facts.

The `memory_search` tool ranks matching note lines with SQLite FTS5/BM25. It matches words and word prefixes (for example, `migrat` finds “migrating”) and returns file names and line numbers. Each search indexes the current eligible Markdown files in memory, so it does not make a retained copy and needs no external API. If SQLite was built without FTS5, the tool falls back to basic word-prefix search.

### Dream: review shared notes locally

An operator can run `fio dream --bot <name> [--config fio.yaml]` once, or `fio dream --help` for usage. This read-only check reports counts and up to 20 pairs of **line numbers** in the selected bot's shared `MEMORY.md`, possible conflicts first. It compares one-line Markdown bullets (`-`, `*`, `+`), up to 100 items and the file's 8,000-byte limit. It ignores profiles, daily files, handoffs, transcripts and private decisions. A shared file can include agent edits; the check cannot establish authorship.

Duplicates ignore case and whitespace. Possible conflicts include different values under the same `label:` or `label =`, and changes to numbers, time units, negations or opposite states in otherwise similar English or Portuguese wording. These are deterministic hints, not judgments. Check the lines and their scope yourself. No model, schedule, saved report, deletion or merge is involved. This is independent of the existing nightly maintenance of automatic facts.

## Changing sessions or accounts

`/new` attempts a handoff before starting fresh. A summary may be missing or incomplete. By default a handoff can be included in a new session or accessed through `fio-memory` for 24 hours after creation. Change the per-bot lifetime in `fio setup` → **Bots** → **Edit bot** → **Handoff TTL**, or set `handoff_ttl_hours` to a positive whole number in `fio.yaml`. Expiry hides the summary but does not delete it; use `/forget` for deletion. Automatic transcript excerpts start at the reset; older retained messages are still searchable with `/recall`. The harness may also compact its own context; [Pi compaction](pi-compaction.md) can delay replies.

A [switch](harness-switching.md) does not move the native session. A returning account may resume its own previous session. On the first prompt after another account has answered, eligible private history can supply recent missed turns: at most 12 messages, 500 characters each, within 2,000 UTF-8 bytes in total. Earlier assistant replies may be omitted first. Disabled memory, missing records, groups and Telegram topics limit continuity. The destination provider can see the supplied context. Confirm important decisions again and check external state before repeating an action.

A narrow temporary mode recognizes the exact Portuguese suffix `sem salvar na memória permanente` on eligible short private Telegram text with one authorized user and memory enabled. The temporary buffer lasts up to five minutes. **Switch with context** can share that text with the next harness, which may retain it. This is not a general natural-language privacy control or a provider retention guarantee.
