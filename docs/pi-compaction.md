# Pi with MCP and compaction

A harness can shorten its native history without changing the relay session. This is different from [switching accounts](harness-switching.md) or asking for `/new`. Compaction may block the next reply. Do not send duplicate work because a reply is slow.

Telegram can display a silent **Compacting context…** notice when the adapter reports an active compaction. Removing the notice is best effort. Missing notices do not establish whether a provider summarized history.

## Local capability check

The [compaction fixture](../test/smoke/pi-compaction.ts) uses a scripted loopback model. It compares the next inference with compaction off and on. Inspect the retained recent message, summary and order of replies, not just payload size. Scripted usage does not measure real provider costs.

After [building](../CONTRIBUTING.md), use a disposable directory outside the checkout. The install downloads dependencies; the fixture needs no provider credentials.

```sh
export FIO_SMOKE_DIR=$(mktemp -d)
mkdir -p "$FIO_SMOKE_DIR/home" "$FIO_SMOKE_DIR/tmp"
npm install --prefix "$FIO_SMOKE_DIR/data/harnesses/pimcp" --install-links --ignore-scripts --no-audit --no-fund --no-save ./packages/fio-pi-acp @openma/pi-acp@0.1.9 @earendil-works/pi-coding-agent@1.10.0
env -i PATH="$PATH" HOME="$FIO_SMOKE_DIR/home" TMPDIR="$FIO_SMOKE_DIR/tmp" FIO_SMOKE_DIR="$FIO_SMOKE_DIR" timeout 60 node --import tsx test/smoke/pi-compaction.ts
```
