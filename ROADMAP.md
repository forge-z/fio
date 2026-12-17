# Fio roadmap

Ship the beta for [one trust group per deployment](SECURITY.md). Bots can already [delegate tasks to teammates](docs/tools.md#bot-teams), including to bots without a messaging gateway. The steps below are planned, not beta requirements.

## Implementation order

1. **Test sandbox options.** Try Landlock first, then compare Bubblewrap on Docker (ARM64 and AMD64). Measure startup time and memory. Check which files and processes each agent can access.
2. **Isolate each agent.** Protect private workspaces, memory, credentials and relay state. Verify that login, MCP, schedules and harness switching still work. If requested isolation is unavailable, stop and explain why.
3. **Make gateways optional in setup.** Let users create internal agents from the interactive menu without a separate Telegram or WhatsApp account for each one.
4. **Share project files.** Give members explicit read or write access to selected folders. Project membership does not grant access to private chats, memory or tools.
5. **Make local delegation asynchronous.** Let authorized agents send tasks and return results without blocking the current turn. Keep cancellation, deadlines and loop prevention.
6. **Configure collaboration permissions.** Configure who can start a conversation in each direction. Keep private histories and credentials separate.

## Design constraints

Keep setup in the CLI, with one Docker container, no extra privileges and no required external services for collaboration.

For example, a researcher shares sources with a writer. A video editor and a narrator use the finished script in parallel. A reviewer checks their work. Only the project files and task results need to travel between agents.
