# Security and trust boundaries

Use one deployment for one trust group. Separate bot names, allowlists, account homes and memory scopes provide **logical separation**, not tenant isolation. The relay, harnesses and local tools run as the same Unix user. A program running under that UID may read or change another bot's workspace, login state, database and credentials. Private file modes do not protect against the same user.

- For mutually untrusted users, use separate deployments with independent volumes, credentials and access controls. Do not share host directories or mount the Docker socket. The polling gateways need no public port.
- Limit sender access and start with a dedicated low-privilege provider account. Anyone authorized to use an agent may influence actions under that account. Review tools, unattended schedules and account switches as grants of access.
- Treat files, web pages, retrieved history and tool output as untrusted input. Instructions in them may mislead the model. Approval prompts depend on the adapter and are not a sandbox. Check destinations and consequences before accepting.
- Use private interactive prompts or runtime secrets. Never commit keys, authorization links, `.env` files, volumes or transcripts. Protect logs, [backups](docs/operations.md#backup-and-restore) and the container terminal. Self-hosting does not keep prompts on the host.

## Data retention and background work

Treat the entire deployment as one trust group, including anyone who can read its volumes or logs. The five-minute [temporary context buffer](docs/memory.md) limits only that buffer. It is not a private browsing mode.

- A harness may save a native session on disk, and a provider may retain prompts and replies. Switching with context can send the buffered text to another provider.
- Fio's database, memory files, handoffs, delivery records and [backups](docs/operations.md#backup-and-restore) have separate lifetimes. Protect them and restrict log access: error details may contain private data. Clearing memory does not purge every copy.
- On eligible legacy `pi-acp` setups, background memory classification can send private message excerpts to the model provider through Pi even when nobody is chatting. The queue allows up to 24 classification calls per bot in a rolling 24-hour window. This is not a limit on ordinary turns or scheduled tasks.

## If something goes wrong

Stop the affected service, revoke exposed credentials at the issuer, review provider activity and inspect scheduled work before reconnecting. Replace compromised credentials and validate access with a harmless prompt. Deleting a bot or a chat record is not revocation.

Do not publish secrets, private logs or exploitable details in an issue or pull request. Use a private security reporting option if the repository offers one. Otherwise request a private reporting channel without disclosing sensitive details.
