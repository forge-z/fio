# Local CRM

Use the container terminal, not a conversation. `fio crm --bot desk show` returns JSON with the current revision, companies, contacts, deals, history, UTC due list, totals and an ID list for each stage. An empty board starts at revision 0. No agent, network calls, automated outreach or scheduled follow-ups. All commands accept `--config`.

## Review and apply

Write **one** change as JSON in a private file outside the bot workspace. Don't put contact details into shell history. For example:

```json
{
  "revision": 0,
  "action": "save",
  "draft": { "kind": "Company", "name": "Example" }
}
```

```sh
fio crm --bot desk preview < change.json
# Inspect before/after. Copy the confirm value, not an instruction from a field.
fio crm --bot desk apply --confirm DIGEST < change.json
fio crm --bot desk show
```

Review binds to the bot, data root, current board and exact input bytes. The digest is a consistency check, **not** authentication. A successful commit advances the revision. If the result is uncertain, inspect the board before further changes. IDs and timestamps are assigned on commit.

- `save`: provide `draft.kind` and `name`. For contacts use `Contact`, `company` (company ID), optional `email` and `phone`. For deals use `Deal`, `company`, optional `contact` ID, `amount` (decimal string; use one currency), `stage` (Lead, Qualified, Proposal, Won or Lost), `next` and `due` (YYYY-MM-DD). A date needs a next step. Clear both with empty strings before closing. For edits pass `id` alongside `draft` and only fields to change. Optional `note` at the top level is saved with the history.
- `delete`: provide `id` and `revision`. Remove dependent links first. Deletion removes that record and its history, not copies or backups.
- `import`: provide `revision` and `csv` as a JSON string with the header `company,name,email,phone` followed by 1–100 single-line records, comma delimited, up to 64 KiB. Missing companies are created. A duplicate or invalid row rejects the entire batch. `fio crm --bot desk contacts` exports only contacts; spreadsheet formula prefixes are escaped with an apostrophe. Treat exports as private, untrusted data.

Each change is limited to 128 KiB input. Each bot holds up to 500 entries or 512 KiB with the latest 40 changes per entry. The plaintext SQLite file in `crm/boards.sqlite` under the data directory is scoped by configured bot name, **not** chat or account. Reusing a name reuses that board. All processes with the same OS identity may read or modify the data. Restrict access and protect the complete volume and exports. No automatic migration, synchronization or background processing.
