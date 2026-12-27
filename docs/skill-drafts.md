# Private skill drafts

Use `fio skill-drafts --help` in the operator's terminal to draft and compare instructions without changing what a bot sees. This is separate from [installed skills and procedure promotion](tools.md#local-agent-skills). It works with Skills disabled. There is no chat command, MCP tool, background learner or provider call. Nothing in the library is added to prompts, installed or run.

## Draft a workflow

Use a private working directory outside your repositories, workspaces and skill directories. Keep real messages, personal data and secrets out of examples. `suggest` takes one example per line on standard input. It needs no config and writes only to standard output:

```sh
umask 077
fio skill-drafts suggest <<'EOF'
Review batch alpha
Review batch beta
EOF
```

A phrase of two to five words shared by distinct examples seeds an editable YAML template. Repeating the same request is not enough. The suggestion can include words from the examples; check them, choose a valid name and **write the steps yourself**. You can also start from scratch. For example, save this as `draft.yaml`:

```yaml
name: review-batch
description: Review a batch for missing items.
triggers:
  - review batch
  - inspect lot
body: |
  1. Compare the provided item list with the checklist.
  2. Report missing items. Ask for clarification if the list is incomplete.
```

Replace `writer` below with a configured bot. Fio uses the usual `--config`, `FIO_CONFIG` and `FIO_DATA_DIR` selection. Run `check` before saving to see changes and possible duplicates among that bot's current drafts. Equal descriptions, equal steps and shared trigger phrases after normalization are warnings, not blocks. Installed skills are not scanned.

```sh
fio skill-drafts --bot writer check < draft.yaml
fio skill-drafts --bot writer save < draft.yaml
fio skill-drafts --bot writer list "inspect lot"
```

`list` without a query shows all current drafts. A query searches names, descriptions and triggers. Use a unique [skill name](tools.md#local-agent-skills) (1–64 lowercase letters, digits and single hyphens between words), a one-line description (up to 400 characters), 1–20 single-line triggers (500 characters total), and Markdown steps (up to 6,000 characters). Use one YAML map without aliases. All input is UTF-8, at most 64 KiB. Examples and tests accept up to 100 nonempty lines of 512 characters each.

## Test, revise and review

Test the current saved draft against positive (`+`) and negative (`-`) examples. Results list test numbers and all matching draft names, not the example text. A wrong prediction for the selected draft gives a nonzero exit status. Phrases match contiguous whole words, ignoring case, accents and punctuation. This only tests a local heuristic, not how an agent selects skills. Neither examples nor tests are stored by Fio.

```sh
fio skill-drafts --bot writer test review-batch <<'EOF'
+ Please review batch gamma
+ Inspect lot delta
- Review batches by month
EOF
```

For an edit, get a fresh copy and keep its `name` and `revision`. Saving without `revision` creates a new draft, never overwrites one. Stale and unchanged edits are refused. After a conflict keep your edits separately, get the latest version and merge by hand.

```sh
fio skill-drafts --bot writer show review-batch > edit.yaml
# Edit the steps in edit.yaml, then:
fio skill-drafts --bot writer check < edit.yaml
fio skill-drafts --bot writer save < edit.yaml
fio skill-drafts --bot writer history review-batch
```

Use the actual numbers from `history`. Revision numbers are allocated across a bot's library, not separately per draft. For example, if revision 1 was the original and 2 is current:

```sh
fio skill-drafts --bot writer diff review-batch 1 2
fio skill-drafts --bot writer show review-batch 1
fio skill-drafts --bot writer export review-batch 1 > skill-review.txt
fio skill-drafts --bot writer restore review-batch 1 --current 2
```

`diff` shows a changed span per field; omit the second number to compare to the latest. `export` requires a specific saved revision. It prints quoted metadata, `disable-model-invocation: true` and steps, not triggers or history. The flag is a review precaution, **not an enforcement mechanism**. Treat the text as untrusted. The CLI takes no destination path; shell redirection can overwrite a file, so use a new private text file, never a live skill or prompt.

`restore` appends a new revision. Each bot keeps up to 30 drafts and the latest 20 versions per draft. To delete one draft and its entire history, use `fio skill-drafts --bot writer remove review-batch --current 3` with the actual latest revision. Neither removal nor pruning recalls copies, logs, terminal history, exports or backups.

## Storage and boundaries

Drafts live in plaintext SQLite at `<data_dir>/skill-drafts/<bot>.sqlite`, **not** in `fio.sqlite` or the installed catalog. The CLI requires a private directory (0700) and files (0600), rejects links, and refuses overlap with the config or any configured bot's workspace, memory or channel state. Keep the data directory outside workspaces and not writable by group or others. Protect the volume and [backups](operations.md#backup-and-restore); do not repurpose a bot name or storage location for a different owner. Chat deletion and disabling Skills do not clear drafts.

Access is local operator access, not per-chat authentication. Each bot has its own library; no chat, scheduled task or teammate gets a draft through Fio. As elsewhere in [Fio's trust model](../SECURITY.md), a program with the same operating-system account can access files or run the CLI. Use separate deployments for untrusted users.
