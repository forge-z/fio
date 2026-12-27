# Read usage and health reports

Send `/telemetry` in a private conversation for the last 24 hours of **that chat**. Use `/telemetry 6` for six hours, `/telemetry 30d` for 30 days or `/telemetry 90d` for 90 days. Chat commands accept whole hours from 1 to 168 or those two day presets. The existing sender checks apply, including owner-only access on WhatsApp. There is no chat command for another chat or bot.

For **all chats of one bot**, including the console, use the container terminal:

```sh
fio telemetry --bot desk --hours 24
fio telemetry --bot desk --days 30
fio telemetry --bot desk --days 90 --json
fio telemetry --help
```

Choose `--hours` or `--days`, not both. The CLI has the same default and reads an existing SQLite database without migrating it, recovering deliveries or starting the agent. Reports use recorded outcomes only. They don't probe tools, providers or accounts, start monitors, or trigger retries.

## Coverage and limits

- **Turns** count recorded relay attempts, including errors. A turn can include several messages or model requests. **Handoffs** are separate summary attempts. This is not a log of individual requests, tool calls, scheduled jobs or temporary conversations.
- Each report takes the newest **10,000** matching attempts by start time in the rolling window, including both endpoints. Equal starts use recording order. **Partial** means older matches were omitted. Even a complete scan can only show retained records; Fio normally prunes turns older than 90 days.
- **Harness / model** combines turns and handoffs. The harness is the preset family matching the executable name, or `custom`. The model is the live ACP selection before the prompt, not proof of backend routing. Fio accepts short model IDs, optionally prefixed by a provider, not arbitrary display text. Missing, unsupported and older labels are `unknown`; Fio doesn't infer them from today's settings. The first 32 distinct pairs encountered are shown separately; others share an `(other)` row. Chat replies may omit trailing groups to fit one message.
- `--json` returns the [typed aggregate](../src/telemetry.ts): `scope`, `hours`, `limit`, `partial`, `turns`, `handoffs`, `combined`, `byHarnessModel`, `sessionCostUsd` and `health`. It includes no raw events, chat or session IDs, messages, error text, commands or account tags. Treat model labels and aggregates as private. A chat reply can be retained like any other message.

## Read the figures

- **Latency** is elapsed time recorded by the relay in milliseconds, including setup, tool waits and failures. It isn't time to first token. The median averages the two middle values for even samples. The p90 uses nearest rank. Invalid durations are excluded.
- **Prompt chars** measures relay text, not the model's entire input. The harness may add history, instructions, files and tool results. **Context peak** is the largest reported context snapshot; legacy values may be stale.
- **Tokens** are summed independently only for the verified Codex ACP versions listed in the report. Input excludes cache. Reported total is not reconstructed. Cache hit divides cache reads by all prompt tokens only where input, read, write and output add up to the reported total and the prompt is nonempty.
- **End-to-end output tokens/s** divides summed verified output by summed relay seconds on the same nonfailed, noncancelled attempts with positive output and duration. This measures effective throughput, not streaming or model decoding speed.
- **Peak cumulative session cost** is the highest USD session balance reported by ACP during sampled prompts, using the last cost update per prompt. It may include earlier activity outside the window. Session balances are never added together or attributed to one model. There is no price estimate, subscription quota lookup or billing reconciliation.

Check the sample counts before comparing periods. Missing values are unavailable (`null` in JSON), not zero. Use provider billing for actual charges.

## Attempt health

Each source is a **harness family and attempt kind** (turn or handoff) in the report scope. It combines models and accounts in that family; the CLI also pools chats. An error can be local to the relay. This is not a service uptime check.

One failure shows `error`. Two consecutive failures starting at most 15 minutes apart open one `incident`. Further failures within 15 minutes of the preceding one don't open duplicates. A subsequent non-error records `recovered`; an ordinary non-error shows `success`. Cancellations and other sources don't affect the streak. With no evidence or a latest start older than 15 minutes, current health is `unknown`. Silence never counts as recovery. Incident and recovery counts cover only the sampled window. For a missing or stopped bot, see [operations](operations.md).
