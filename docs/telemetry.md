# Read usage reports

Send `/telemetry 6` in a private conversation to inspect that chat. For **all chats** of one bot, including the console, use the container terminal:

```sh
fio telemetry --bot desk --hours 24
```

Both accept whole hours from 1 to 168 and default to 24. The CLI reads an existing SQLite database without starting the agent. Run a console check first if there is no database yet.

- **Turns** count recorded prompt attempts, including errors. One turn can include several messages or model requests. **Handoffs** are separate summary attempts.
- **Prompt chars** measures relay text, not the model's full input. The harness may add history, instructions, files and tool results.
- Context and token figures depend on adapter reports and version support. Missing or unverified usage is not zero. Check coverage before comparing two periods; use provider billing for actual charges.

See [operations](operations.md) if a bot is missing or stopped.
