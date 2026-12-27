# Local owner workflows

Use `fio workflows --help` in a private terminal as the Fio service user. Track one ordered checklist, an optional evidence review and up to 12 follow-ups per configured bot. This is a notebook for the operator, **not a queue for an agent**. It works with the relay stopped. It never opens a chat, calls a harness, schedules work, sends alerts, grants permission or resumes a turn. There is no chat command or tool for this board.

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

Read the JSON `revision` before editing. Every successful write returns the bot name and a new revision. Use that number as `--rev` for the next change. The entire board shares a revision, including follow-ups and review expiry. If another writer or expiry invalidates it, read again and reconsider the change. Do not retry blindly.

- `status` shows steps in order, how many are **reported**, the next step, any current note, all follow-ups and a review summary. `advance` moves one step, never checks the result and never runs the step. The final task state is `reported`, not verified.
- `note` records a checkpoint; `block` requires a reason. Pipe `{"note":"Waiting for the sample"}` to either. `pause` and `block` prevent advancement until a manual `resume`. These commands only affect tracking. Each task change replaces or clears the note.
- `cancel` ends tracking. `start` replaces a reported or cancelled checklist **and its review**, not the follow-ups. There is no archive. `clear` erases the whole board except for the revision.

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

At one hour past the deadline even a verified review expires. The next access to that bot removes the review details, leaves `expired` and advances the revision. There is no background cleanup. `clear-review` removes the review without changing the checklist. Missing or expired evidence never counts as success.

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
- `due` also shows a review summary and a `blocked` or `stalled` signal, never steps, notes or evidence. An active task stalls after 24 hours without a checklist update. `dismiss` hides the signal until the checklist changes, not until the next follow-up edit. Nothing checks an inbox or notifies you when an item is ready.

## Input and privacy

Pipe one UTF-8 JSON object (up to 32 KiB) for actions that take text. Use non-empty single lines. Limits: 1–20 steps, 180 characters per step or goal, 300 per note, 240 per criterion or finding, 120 per source or follow-up title. Use timestamps like `YYYY-MM-DDTHH:mmZ` (seconds and optional three-digit milliseconds also accepted). Keep secrets out of inputs, shell history, output and logs.

Data is plaintext in `.workflows/owner.sqlite` under the data directory, created on first use (directory `0700`, file `0600`). Use a data directory outside every bot workspace. The CLI refuses overlap and requires the configured bot's exact name. No conversation or chat ID is linked. The local account is the owner boundary; this is [not isolation from programs running as that user](../SECURITY.md). Protect the volume and backups. Clear the board before retiring a bot or reusing a data directory; deletion or expiry does not remove backup copies.
