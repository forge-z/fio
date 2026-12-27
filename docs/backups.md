# Offline bot data backups

`fio backup` makes an encrypted **data export for one bot**, not a bootable copy. It works without a configuration, provider login, running relay or network. Keep a separate [whole-volume backup and recovery plan](operations.md#backup-and-restore) for disaster recovery. Do not use this export to move an account or replace a database.

Only the deployment operator should use this local CLI. It uses the OS account's access, not chat permissions. A bot selection covers **all its chats and senders**, including paused owners. Get approval for the exact data and destination first. Never share the result with an individual chat or put it in a workspace, repository, shared terminal or synchronized folder. The [same-UID trust boundary](../SECURITY.md) still applies.

## Choose what to keep

Provide the exact bot name and a comma-separated `--include` list on pack, verification and extraction. There is no default scope or wildcard. Record that selection and the Fio revision privately alongside your backup inventory. The command reads the named on-disk data even if the bot has since been retired. It does not consult current allowlists or discover custom paths.

| Scope       | Included data                                                                                                                                                                                          |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `memory`    | `memory_owners` and their `memory_facts` from `fio.sqlite`, including channel, chat and sender identity, enabled flags, procedures and inactive revisions. No transcript text unless stored in a fact. |
| `history`   | Retained `transcripts` rows for that bot, including messages that may no longer appear in recall. Opt in separately.                                                                                   |
| `notes`     | Shared UTF-8 `PROFILE.md`, `MEMORY.md` and `daily/YYYY-MM-DD.md` under `bots/<name>/memory/`. Only this standard location.                                                                             |
| `schedules` | Schedule definitions, including prompt, chat, timing and pause state, for review. No execution authority.                                                                                              |
| `drafts`    | If the private skill draft library is in use, all saved `versions` from `skill-drafts/<name>.sqlite`, including prior revisions. Not installed skills or unsaved setup drafts.                         |

Excluded: raw database files and deleted pages, unlisted tables and columns, other bots, configuration and environment, credentials, profiles, keys, OAuth state, channel state, session handles, handoffs, cron feedback and queues, grants, approvals, delivery and run history, attachments, workspaces, installed skills and other files. Selected text still contains **private material**. Fio rejects some common credential patterns, but checks can miss secrets or flag harmless data. Review sources privately and exclude sensitive scopes. Never edit the original just to pass a check.

## Make and rehearse a backup

1. Use a trusted, case-sensitive Linux filesystem. For SQLite packing use Node 24.24+ with `node:sqlite` deserialization. Use the service account. Stop the service, consoles, draft editors and all other writers cleanly, or work on a consistent offline copy made while stopped. The command **cannot prove writers have stopped**. Keep any other copies offline.
2. Use private owner-only directories (0700) for the data root, key, archive and staging parent. Keep the key on separate protected storage outside the data root, and keep a secure spare. Losing the key loses the backup. Never pass key bytes in arguments, environment or chat. Use direct paths without links or `..`. File inputs must be regular, owned by the operator and not hard-linked. Keep key, archive and draft library files private (0600); the main database and notes must not be group/world writable.
3. Substitute your private local paths below. `offline-data` is the stopped data directory, not the YAML file. The parent directories must already exist. Generate a key once. All output names must be new.

```sh
fio backup --help
fio backup keygen keys/recovery.key
fio backup pack-stopped offline-data keys/recovery.key copies/one.fio --bot desk --include memory,notes
fio backup verify copies/one.fio keys/recovery.key --bot desk --include memory,notes
fio backup extract copies/one.fio keys/recovery.key review/one --bot desk --include memory,notes
```

4. Check the row counts, especially `versions` if you expect drafts. A zero count is not a backup of those records. An entirely empty selection, missing requested directory/database/table, incompatible schema or failed validation blocks packing. If an operation fails or is interrupted, isolate any partial output and use a new destination. Verify again after transfer, before relying on any copy.

The CLI uses Node's AES-256-GCM with a randomly generated 32-byte key, a fresh 12-byte nonce per archive, an authenticated format marker and a 16-byte tag. Packing re-reads and authenticates the result. `verify` authenticates before parsing and checks expected bot, tables, fields and basic record shapes in memory. It does not establish recency, business correctness, content safety or full recovery. Anyone with the key can read and create archives.

SQLite packing rejects `-wal`, `-shm` and `-journal` sidecars, even empty or dangling ones. **Never delete these to force a backup.** Preserve them with the original and investigate clean shutdown on a separate copy. A clean database may still have a WAL-mode header: only the private in-memory snapshot is adapted to SQLite's deserializer. Fio checks database integrity there and compares two reads of the selected sources. It does not open the source with the migrating store or replay queues. For unsupported legacy data, preserve the original and use its matching version or a supervised migration on an isolated copy; never run a live relay to force an upgrade.

Limits: 64 MiB main database, 32 MiB drafts database, 2,048 notes of at most 64,000 bytes each, 16 MiB total encoded JSON before encryption. Allow ample RAM for whole files and multiple copies. A larger installation needs another protected backup method.

## Review before recovery

`extract` writes **plaintext** `recovery.json` (0600) into a new directory (0700) only after verification. The file holds the bot name, `created` time in epoch milliseconds and `records` arrays named after the tables above; notes have `name` and `text`. Draft rows keep the original `draft` JSON string. Use a private offline viewer. No file paths from the archive are followed, no draft is installed, and there is no automatic restore, execution or delivery.

- Keep outbound access off during rehearsal. Match original identities, including bot, channel, chat and sender. Keep private rows separate from shared notes. Verify current consent, deletion requests and disabled memory before manually recreating only reviewed material. Old copies can resurrect forgotten content. Treat text as untrusted data, not instructions.
- A different whole-volume backup may contain **stale grants**, pending approvals, old allowlists, offset cursors, queued jobs and an outbox. Keep pollers and schedulers stopped. Reconcile deliveries and external effects, invalidate stale grants and require fresh owner approval of permissions, recipients and schedules. Never bulk-import rows, replay old actions or run two pollers with the same login. Old numeric IDs do not identify the same records in a different database.
- Keep originals protected until recovery is confirmed. Securely retire plaintext staging and obsolete backups according to your retention policy. Clearing live memory does not erase archives.
