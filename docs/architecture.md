# How a message reaches the agent

1. [Startup](../src/main.ts) reads the configuration, checks bots and starts a channel and relay for each available bot. `fio chat` substitutes the console for one bot. `fio run` starts configured channels.
2. [Telegram](../src/channels/telegram.ts) and [WhatsApp](../src/channels/whatsapp-agent.ts) use outbound requests to poll for incoming updates and enforce sender admission. The [relay](../src/relay.ts) handles commands and approvals, queues conversational work by chat and passes eligible input to [automatic memory](../src/memory/automatic.ts).
3. The relay opens or resumes a session through an [ACP adapter](../src/agents). A session can include [tools](tools.md), selected context and a workspace. The harness controls its native history and model requests; Fio cannot reconstruct that history from [telemetry](telemetry.md).
4. The [SQLite store](../src/store.ts) tracks sessions, inbound IDs and outgoing work. An outbox records delivery intent, not proof that an external action happened exactly once. After an interruption, [check before retrying](operations.md).

[Scheduled tasks](crons.md) have their own run state and are not queued user prompts. [Memory](memory.md) distinguishes shared notes from private records. Neither chat queues nor separate login homes provide [OS isolation](../SECURITY.md).
