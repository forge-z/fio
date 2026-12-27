# Local owner workflows

Use `fio workflows --help` in a private terminal as the Fio service user. Track one ordered checklist, an optional evidence review and up to 12 follow-ups per configured bot. This is a notebook for the operator, **not a queue for an agent**. The CLI works with the relay stopped. It never calls a harness, schedules work, grants permission or resumes a turn. There is no chat command or tool for this board. An optional [Telegram watch](#optional-telegram-watch) can send a count to the sole owner. It is off by default.

## Try a checklist

Use an existing bot name in place of `desk`. All actions accept `--config FILE` and use the usual `FIO_CONFIG` and `FIO_DATA_DIR` defaults. The examples assume an empty board. In a container, pipe input without allocating a TTY (for example, `docker compose exec -T fio fio workflows start ...`).

```sh
fio workflows status --bot desk

due=$(node -p 'new Date(Date.now() + 2 * 3600000).toISOString()')
fio workflows start --bot desk --rev 0 <<JSON
{"goal":"Check sample export","steps":["Make sample","Count rows"],
 "criterion":"The sample has two data rows","due":"$due"}
JSON

# Do the work separately. Report only the first step.
fio workflows advance --bot desk --rev 1
fio workflows status --bot desk
```

Read the JSON `revision` before editing. Every successful write returns the bot name and a new revision. Use that number as `--rev` for the next change. The entire board shares a revision, including follow-ups, watch settings and review expiry. If another writer or expiry invalidates it, read again and reconsider the change. Do not retry blindly.

- `status` shows steps in order, how many are **reported**, the next step, any current note, all follow-ups and a review summary. `advance` moves one step, never checks the result and never runs the step. The final task state is `reported`, not verified.
- `note` records a checkpoint; `block` requires a reason. Pipe `{"note":"Waiting for the sample"}` to either. `pause` and `block` prevent advancement until a manual `resume`. These commands only affect tracking. Each task change replaces or clears the note.
- `cancel` ends tracking. `start` replaces a reported or cancelled checklist **and its review**, not the follow-ups. There is no archive. `clear` erases the board and turns off any watch. The revision and notice rate limit survive.

## Check evidence separately

`criterion` and `due` are an optional pair on `start`. Use a testable result and a future UTC deadline within 24 hours. After reporting the last step, inspect the actual result independently. Only use `verify` if you observed the criterion was met:

```sh
fio workflows advance --bot desk --rev 2
fio workflows review --bot desk
fio workflows verify --bot desk --rev 3 <<'JSON'
{"source":"Sample export","finding":"Counted two data rows excluding the header"}
JSON
fio workflows review --bot desk
```

Only `review` includes the criterion, evidence and confirmation time. `pending` means tracking is ongoing; cancellation yields `unknown`. Reporting all steps yields `unverified`. A one-time `verify` records the operator's assessment as `verified`, **not** automated proof or approval to act. An unconfirmed result is overdue at the deadline. Confirmations from then on are marked late. Pausing does not stop the clock.

At one hour past the deadline even a verified review expires. The next workflow CLI access to that bot removes the review details, leaves `expired` and advances the revision. There is no background cleanup. `clear-review` removes the review without changing the checklist. Missing or expired evidence never counts as success.

## Review follow-ups on demand

```sh
fio workflows follow --bot desk --rev 4 <<JSON
{"title":"Check for sample feedback","due":"$due","lead":4}
JSON
fio workflows due --bot desk
fio workflows snooze --bot desk --rev 5 --id 5
fio workflows done --bot desk --rev 6 --id 5
```

- `follow` takes a future UTC deadline within 365 days. `lead` is hours before the deadline to begin review: 0, 4, 24 (default) or 48. An item can be ready immediately. `due` lists only ready follow-ups, earliest deadline first; use their `id` with `snooze` or `done`. Snoozing a ready item delays review four hours without moving the deadline. Check the original source yourself before removing an item with `done`.
- `due` also shows a review summary and a `blocked` or `stalled` signal, never steps, notes or evidence. An active task stalls after 24 hours without a checklist update. `dismiss` hides the signal until the checklist changes, not until the next follow-up edit. Nothing checks an inbox.

For a short local review run `fio workflows brief --bot desk`. It shows reported steps versus total, review status, watch status and the number of items needing attention. `top` lists at most three: a blocker first, then overdue follow-ups, a stalled checklist, then other ready follow-ups. Ties use deadline then ID. Use `due` for titles, `status` for the checkpoint and `review` for evidence.

`nextAttentionAt` is the next time a follow-up will become ready or an active checklist will stall if nothing changes. `null` means no further items are expected to become ready, not that the current list is empty. This is not a promised notification time. An evidence deadline is **not** a follow-up or a notification trigger.

## Optional Telegram watch

`watch` authorizes **one 24-hour window** of count-only notices. It requires an enabled Telegram bot with exactly one `allowed_user_ids` entry. Check that the owner has already opened a private chat with this bot. Use the numeric Telegram bot ID and that owner's numeric user ID, **never a token**. The example IDs are placeholders. Review the current board and substitute the actual revision at each write:

```sh
fio workflows brief --bot desk
fio workflows watch --bot desk --rev 7 <<'JSON'
{"botId":123,"ownerId":456}
JSON
fio workflows brief --bot desk
# Stop early, even with the relay offline:
fio workflows unwatch --bot desk --rev 8
```

- The CLI checks the owner against configuration. The running relay also checks the live Telegram bot ID and sole owner against the approved pair. A wrong bot ID, changed owner, group, topic, WhatsApp or console cannot receive the notice. `enabled` in `brief` means a local authorization, not a live connection or confirmation of delivery. Unwatch before changing the pairing.
- `fio run` checks about every five minutes. Notices are allowed only from 08:00 inclusive to 20:00 exclusive in the bot's `timezone` (otherwise the runtime zone), outside any Telegram `status_quiet_hours`. Busy turns and temporary conversations defer checks. This is not a precise reminder.
- Items already ready at approval are skipped. Each check groups **new, still-ready** follow-ups and blocked or stalled signals into a single count. Nothing is sent for titles, notes, evidence, completion or an already-counted item's deadline passing. Snoozing allows one more notice when ready again; dismissal hides the current signal. There is no backlog of past states.
- At most three attempts per bot in any 24 hours, at least four hours apart, including failed or interrupted attempts. Each batch is recorded **before** sending, without outbox retry. Revocation, a competing edit, interruption or delivery error can lose a notice. A send already handed off cannot be recalled. Use `brief` locally even if nothing arrives.
- `brief` shows `watch.status` (`off`, `enabled`, `spent` or `expired`), and for a retained window the UTC end and attempt count. Claims do not change your board revision. A restart keeps only the remaining window and budget; no edit, delivery or restart renews them. After expiry run `watch` again with the current revision if wanted. To replace a live window use `unwatch` first.

## Input and privacy

Pipe one UTF-8 JSON object (up to 32 KiB) for actions that take text. Use non-empty single lines. Limits: 1–20 steps, 180 characters per step or goal, 300 per note, 240 per criterion or finding, 120 per source or follow-up title. Use timestamps like `YYYY-MM-DDTHH:mmZ` (seconds and optional three-digit milliseconds also accepted). Keep secrets out of inputs, shell history, output and logs.

Data is plaintext in `.workflows/owner.sqlite` under the data directory, created on first use (directory `0700`, file `0600`). Use a data directory outside every bot workspace. The CLI refuses overlap and requires the configured bot's exact name. No transcript or raw chat ID is linked. Watch metadata includes a fingerprint of the approved pair, window start, item keys and up to three attempt times. `unwatch` removes the pairing and keys; rate-limit timestamps may remain. Stop watches before downgrading or restoring backups: an old database can also restore old authorizations and claim state. The local account is the owner boundary; this is [not isolation from programs running as that user](../SECURITY.md). Protect the volume and backups. Clear the board before retiring a bot or reusing a data directory; deletion or expiry does not remove backup copies.
