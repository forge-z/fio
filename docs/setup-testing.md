# Test a disposable configuration

## With Docker

After `docker compose up -d --build`, run this from the same checkout in a POSIX shell. It starts a separate container with no network and no service volume. Use the unmodified example, not your own configuration.

```sh
docker run --rm -i --network none "$(docker compose images -q fio)" sh -ec '
  cat > "$FIO_CONFIG"
  printf "%s\n" /status /help | fio chat --bot claude
' < fio.example.yaml
```

Look for `Bot: claude`, `Session: none yet` and the command list. A warning about missing workspace instruction files is expected. No model answered. The test container exits and is removed; the Compose service still needs [setup](../README.md#get-your-first-reply).

The image reads `/data/fio.yaml`. Each bot gets its own workspace under `/data/bots/<name>/workspace`, separate from memory and channel state. Never overwrite an existing configuration with the example.

## From source

After [building from source](../CONTRIBUTING.md), run this POSIX shell example from the repository root. It uses a private temporary directory and a minimal environment. The example configuration has no real credentials. The console command receives only local relay controls; do not enter a model prompt or run the messaging service.

```sh
(
  set -eu
  umask 077
  scratch=$(mktemp -d)
  cp fio.example.yaml "$scratch/fio.yaml"
  fio_test() {
    env -i PATH="$PATH" HOME="$scratch" TMPDIR="$scratch" FIO_CONFIG="$scratch/fio.yaml" FIO_DATA_DIR="$scratch/data" node dist/main.js "$@"
  }
  fio_test setup harness --bot claude --list
  fio_test setup mcp --bot claude
  printf '%s\n' /status /help | fio_test chat --bot claude
  fio_test telemetry --bot claude --hours 24
  printf 'Disposable directory: %s\n' "$scratch"
)
```

Expect an unmanaged account, no extra MCP servers, a console status with no session yet and a report with zero turns. A warning about missing workspace instruction files is normal. Remove the printed temporary directory after inspection. Use a real TTY to check the interactive setup menu: piping answers can select a different interface.
