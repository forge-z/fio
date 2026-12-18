# Fio Deck relay and connector

The Deck client and `fio run` each open an outbound WSS connection to the Deck relay. Fio needs no published port, public hostname, or host networking. The macOS app is not part of this delivery.

## Deploy and configure

1. Create a separate Docker Compose resource in Coolify for `deck-relay/docker-compose.yml` from the repository root. Assign an HTTPS domain to service `deck-relay` on internal port 8080; Coolify terminates TLS and forwards WebSocket upgrades. The relay itself exposes `GET /healthz` for container health.
2. Copy the generated `SERVICE_PASSWORD_64_DECKRELAY` value privately. The default server ID is `fio`; set `DECK_SERVER_ID` for a different ID. To host multiple Fio instances behind a single relay, set `DECK_SERVERS_B64` to a base64-encoded JSON object mapping server IDs to distinct server credentials. It supersedes the single-server settings. IDs use 1–48 letters, digits, underscores or hyphens. Credentials use 32–128 characters from the same alphabet.
3. In the Fio container, run `fio setup → Deck → Configure relay URL / credential`. Enter the relay's `wss://` origin, server ID and credential at the hidden prompt. Select **Enable/disable** to enable it. Relay settings apply without restarting Fio.
4. In **Bots → New bot (or Edit bot) → Gateway**, choose **Deck only** or **Toggle Deck alongside this gateway** for a Telegram or WhatsApp bot. Save the bot, save the Bots section, then **Save and restart** at the root. A Deck-only bot does not need Team tags.
5. In **Deck → Pair Mac**, generate a code, then use it with the same relay URL in the client. Each code works once and expires after five minutes. In **Deck → Devices**, select a device by number and confirm its name to revoke access. Deck menu changes are saved immediately; choose **Back to Fio setup** without using **Save and restart** for those changes. `fio doctor` reports the connector state, paired-device count and last connection error.

The relay forwards in memory only while both peers are connected. It does not store chat history, queue prompts when Fio is offline, or log frame bodies. It sees plaintext inside the TLS connections, including pairing codes and tokens: run it on infrastructure you trust. Every paired Mac belongs to the same trust group and can access all Deck-enabled bots and their Deck chats. Revoking a device blocks future RPCs and live events and closes its open WebSockets. Revocation does not delete history or cancel a previously accepted turn. Fio stores token/code digests and Deck timelines in `fio.sqlite`, independently of the optional memory transcript. Back up the data directory, including private `deck.json`; treat these files as sensitive. Keep the server ID stable unless you want to re-pair devices.

## Deck client protocol, v1

Connect to `wss://<relay>/v1/deck`. Send UTF-8 JSON in WebSocket text frames, one JSON-RPC 2.0 object at a time. Client requests require a string or safe integer `id` and an object `params`; notifications and batches from clients are not supported. Replies echo `id` and carry `result` or `error: {code, message}`. TLS certificates must validate normally. Incoming client frames are capped at 32 KiB and rate limited; text bodies are capped at 8,192 UTF-16 units (JSON overhead counts toward the frame limit).

### Attach a WebSocket to a device

- New Mac: split the setup code `<serverId>.<code>`, then send `session.pair` with `{ serverId, code, label }` (display label: 1–64 UTF-16 units). Result: `{ device, token }`, where device is `{ id, label, createdAt }`. Save the relay URL, server ID and token in Keychain. Do not save the code.
- Existing Mac or reconnect: send `session.open` with `{ serverId, token }`. Result: `{ device }`. The hello must be the first request and complete before sending anything else. If the socket closes, reconnect with backoff and repeat `session.open`; a revoked token needs fresh pairing.
- Every subsequent request needs `params.token`, even on the already-authenticated socket. No relay or provider credentials are sent to the Mac. Fio itself verifies the token and device on each request.

### RPC

All timestamps are Unix milliseconds. Chat IDs are `deck:<uuid>`; they are independent of ACP session IDs. A message is `{ seq, chatId, role, text, createdAt, clientMessageId, turnId, status }`. User messages have `role: "user"`, a client ID, `turnId: null`, and turn state; their `seq` is the turn ID. Assistant messages have `role: "assistant"`, `clientMessageId: null`, a reference to the user turn, and `status: null`. A chat is `{ id, botId, createdAt, updatedAt, activity }`.

| Method             | Params in addition to `token`       | Result                                                                                                                                                                                                                   |
| ------------------ | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bots.list`        | none                                | `{ items: [{ id, name, label, status: "online" }] }` for running, Deck-enabled bots                                                                                                                                      |
| `chats.create`     | `botId`                             | `{ chat }`, an empty conversation                                                                                                                                                                                        |
| `chats.list`       | optional `botId`, optional `cursor` | `{ items: [chat], nextCursor }`, newest activity first                                                                                                                                                                   |
| `messages.list`    | `chatId`, optional `cursor`         | `{ items: [message], nextCursor, turn, approval }`, ascending by message sequence. `turn` is the latest user message with current state, or null; `approval` is the current approval or null.                            |
| `messages.send`    | `chatId`, `clientMessageId`, `text` | `{ message, duplicate }`. Reuse the same client ID on retry (1–80 letters, digits, underscores or hyphens); a retry returns the first accepted message without another prompt. Only one active turn is allowed per chat. |
| `turn.cancel`      | `chatId`, `turnId`                  | `{ cancelled }`. True means the cancel request was sent; observe `turn.status` for the final state.                                                                                                                      |
| `approval.respond` | `chatId`, `approvalId`, `optionId`  | `{ accepted }`. Use an option from the approval or null to dismiss. Stale or already answered IDs are refused.                                                                                                           |

Pages have at most 20 items. Pass `nextCursor` for another page when non-null. For message catch-up, pass the last seen `seq` as the exclusive lower bound; even if nothing new arrives, reconcile the previous user message with the returned `turn`. For chat list, the cursor is an exclusive upper bound on activity; refresh from the first page for newly active chats.

Per-operation error codes include `-32001` (invalid or revoked token), `-32002` (invalid, expired, or used code), `-32003` (relay cannot contact Fio or connection limit), `-32004` (bot/chat unavailable), and `-32005` (chat already has an active turn), alongside standard JSON-RPC errors.

### Live events and recovery

Live JSON-RPC notifications omit `id` and carry:

- `message.added`: `{ message }` for accepted user messages and final assistant replies.
- `turn.status`: `{ chatId, turnId, status }`. States: `queued`, `running`, `completed`, `failed`, `cancelled` or `interrupted`. Fio marks unfinished turns interrupted on restart; it does not replay them.
- `approval.requested`: `{ chatId, turnId, approvalId, title, options: [{ optionId, name, kind }], expiresAt }`.
- `approval.resolved`: `{ chatId, approvalId }` on answer, cancellation or timeout.

Events can arrive before an RPC response. Deduplicate messages by sequence and reconcile from `messages.list` after a reconnect; the relay does not replay notifications. Text is sent as a final reply, not streamed token by token. Deck is text-only, not a Telegram/WhatsApp slash-command gateway.

The separate connector authenticates its upgrade with `X-Fio-Server-Id` and `Authorization: Bearer <server credential>`. The relay assigns an opaque socket ID, carries the first client request in `{ type: "hello", clientId, payload }`, subsequent ones in `{ type: "rpc", clientId, payload }`, and reports disconnects with `{ type: "leave", clientId }`. Fio replies in `{ type: "ready" | "deny" | "reply", clientId, payload }`: only `ready` opens routing, `deny` forwards an error and closes the client, and `reply` carries normal results/errors/events. The Mac only sees the JSON-RPC payloads.
