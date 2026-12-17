# Executor CLI MCP server

Fio can attach the official Executor CLI to a bot as a stdio MCP server.
`executor mcp` bridges the signed-in host's MCP endpoint over stdio, so the
tools granted to that sign-in appear in chat sessions and cron runs.

Everything is optional and per bot. In `fio setup`, open **Bots**, choose
**New bot** or **Edit bot**, then choose **MCP → Executor CLI**. Complete
the named sign-in and press `s` in MCP, the bot editor, **Bots** and the
main menu. Use setup for sign-in; writing the row alone cannot authorize it.

## Configuration

For advanced reference, setup writes a YAML row like this under the bot:

```yaml
mcp_servers:
  - name: executor-work # any unique server name
    type: executor
    connection: work # required: the named sign-in for this bot
    profile: a1b2c3d4e5f60708 # opaque login id; added by setup only after verification
    command: executor # optional; default "executor" on PATH
```

`connection` is required — there is no global or ambient fallback. `profile`
is an opaque id under `<FIO_DATA_DIR>/executor-cli/profiles/<bot>/<connection>/`
written **only after a login proves the exact named connection**. Each login
attempt gets a fresh random profile directory (mode `0700`, created before
the device flow starts), so a failed, cancelled or wrong-account sign-in can
never disturb the credentials a working server already uses — the row keeps
its previous `profile` id, and discarding the draft never references the
attempt at all.

A server only launches when its profile directory holds a valid
`fio-signin.json` marker `{host: "https://api.executor.sh", connection:
"<name>"}`. Without it — skipped login, failed verification, hand-written
row — that server stays unavailable instead of guessing. No credentials or
tokens are written to `fio.yaml` or logs; the profile holds only the CLI's
own sign-in plus the marker.

## Verified named connection

The device flow does not accept just any successful login. After
`executor login --host https://api.executor.sh` finishes,
`executor whoami --host https://api.executor.sh` must report JSON with all
of:

- `host === "https://api.executor.sh"` (the explicit cloud, never another)
- `access.kind === "connection"` (a scoped grant — an `all` or `tools`
  grant, a missing field or malformed output is rejected)
- `access.name === <your connection>` (exactly the name you entered)

On a mismatch Fio reports what the sign-in actually reached and offers to
retry the device flow so you can approve the matching named connection.
Declining keeps the server row saved but unavailable — and keeps any
previously working profile untouched.

## Setup flow

Choosing **Executor CLI** asks for a connection name, then:

1. Resolves the binary: `executor` on PATH, then a previous private install
   at `<FIO_DATA_DIR>/executor-cli/package/executor`. If neither exists, Fio
   can download the official Linux build (x64 and ARM64) the installer ships:
   it reads the release `SHA256SUMS`, verifies the archive's checksum,
   extracts it with the system `tar` inside a private staging directory under
   the data directory (bounded download; long archive paths preserved), then
   runs `executor --version` and requires exactly the fetched release version
   before publishing. Any failure — bad checksum, wrong version, broken
   archive — leaves a working earlier install untouched.
2. Offers an immediate device-code login into a fresh per-attempt profile,
   verified as above. Skipping leaves the entry saved but unavailable until
   this bot signs in here.

Drafts are drafts: **b** in the MCP menu discards the row (a completed
device sign-in stays in its own profile directory); **r** removes a saved
server without touching profiles on disk.

## Runtime

Each session — chat or cron — resolves a fresh spec and spawns the bridge
through `/usr/bin/env -i` with an explicit assignment list:

```
/usr/bin/env -i HOME=<profile> PATH=<PATH> XDG_STATE_HOME=… \
  XDG_CONFIG_HOME=… XDG_DATA_HOME=… EXECUTOR_DATA_DIR=<profile>/data \
  EXECUTOR_HOST=https://api.executor.sh \
  EXECUTOR_API_KEY= EXECUTOR_ACCESS_TOKEN= \
  <resolved executor> mcp --host https://api.executor.sh
```

Even a client that merges server env over its own defaults can only pass
exactly these variables: ambient sign-ins under `HOME`/`XDG_*` and ambient
`EXECUTOR_API_KEY`/`EXECUTOR_ACCESS_TOKEN`/`EXECUTOR_DATA_DIR` cannot leak
into the spawned CLI, including through the ACP harness's own environment.
The binary is resolved to an absolute path on `PATH` before launch.

If the CLI is missing or the bot's connection has no verified sign-in, that
server alone is skipped for the turn — other MCP servers keep working,
`/status` reports `sign-in` or `setup`, and cron notices read "MCP
credentials are unavailable for server N".

HTTP OAuth (`Executor custom connection link + OAuth PKCE`) and
`Executor API key` providers are unchanged: they are different choices in
the same menu and no existing configuration is migrated.

## Notes and limits

- The sign-in is per bot _and_ connection _and_ login attempt. Renaming a
  bot orphans its profiles; removing a server row leaves profile directories
  on disk for manual cleanup under
  `<FIO_DATA_DIR>/executor-cli/profiles/<bot>/`.
- The private install verifies the official distribution archive
  (`executor-<version>-linux-<x64|arm64>.tgz`, up to 256 MB) and supports
  Linux only. On other platforms install `executor` yourself and let PATH
  resolve it.
- Approvals and tool reach follow the Executor Cloud approval mode chosen
  for that sign-in; Fio does not manage them.
