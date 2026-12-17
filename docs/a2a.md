# Agent2Agent (A2A)

Inbound and outbound A2A are separately opt-in. Fio opens no inbound listener unless `a2a.serve` is configured for `fio run`.

## Outbound A2A peers

Fio can call remote Agent2Agent (A2A) 1.0 peers over JSON-RPC/HTTPS using the built-in `fio-a2a` MCP server, which exposes a single tool: `a2a_call(peer, message, conversation?)`.

Outbound A2A is strictly opt-in per peer and per bot.

## Configuration

Declare peers under top-level `a2a.peers` in `fio.yaml` and grant specific peers to individual bots with `a2a_peers`:

```yaml
a2a:
  # Optional: exact DNS hostnames allowed to resolve to Tailscale (100.64.0.0/10)
  # or private LAN/Docker IPs (10/8, 172.16/12, 192.168/16, fc00::/7).
  private_hosts:
    - peer.forgez.me
  peers:
    researcher:
      card_url: https://researcher.example/.well-known/agent-card.json
      endpoint: https://researcher.example/a2a
      token_env: A2A_RESEARCHER_TOKEN
      # Optional per-peer equivalent (also permits http://127.0.0.1:<port> for local dev):
      # allow_private: true

bots:
  - name: desk
    channel:
      type: telegram
      token_env: TELEGRAM_BOT_TOKEN
      allowed_user_ids: [123456789]
    agent:
      command: npx
      args: ["-y", "@agentclientprotocol/claude-agent-acp@0.117.1"]
    a2a_peers:
      - researcher
```

- `card_url` and `endpoint` must be HTTPS URLs on port 443 without user info, query strings, or fragments (or `http://127.0.0.1:<port>` when `allow_private: true` is set for local development).
- `a2a.private_hosts` (YAML list or comma-separated string of exact DNS hostnames) and per-peer `allow_private: true` opt a peer into Tailscale (`100.64.0.0/10`) and private LAN/Docker (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`) resolution, following `mcp_private_hosts`. Link-local/cloud metadata (`169.254.0.0/16`, `fe80::/10`), loopback DNS, and all HTTP 3xx redirects are always rejected.
- `token_env` names the environment variable or saved Fio credential (`FIO_SAVED_A2A_...`) holding the peer's Bearer token.
- `a2a_peers` must only reference peer names declared under `a2a.peers`.

## Security and isolation

- **Relay-only tokens:** Peer tokens are read in the relay process (`readSecret` or the process environment) and stripped from all harness and MCP subprocess environments. `bot.agent.env` and `bot.mcp_servers` cannot reference peer token variables.
- **Authenticated local bridge:** The `fio-a2a` MCP stdio child runs with an empty environment (`env -i`) and connects to the relay over a one-use authenticated Linux abstract Unix socket.
- **Agent Card validation and strict egress:** Before sending JSON-RPC requests, Fio fetches `card_url` and verifies `supportedInterfaces` advertises the exact configured `endpoint` with `protocolBinding: "JSONRPC"` and `protocolVersion: "1.0"`. Both card and RPC requests resolve DNS to public IPs only, pin the resolved IP on the TLS socket, and reject all HTTP 3xx redirects.
- **Authorized human chats only:** `fio-a2a` is exposed only on authorized interactive human chats (Telegram, WhatsApp, or `fio chat`) when `a2a_peers` is non-empty. Scheduled tasks (crons) and headless bots never receive `fio-a2a`. Calls outside an active authorized human turn are rejected.
- **Scoped conversation handles:** Remote `contextId` values are never exposed directly to the harness. Fio maps `(bot, chat, peer, remote_context_id)` in SQLite to an opaque local handle (`conv_...`). Passing a handle from another bot, chat, or peer is rejected.

## Protocol behavior

- Calls use JSON-RPC 2.0 over HTTPS with `A2A-Version: 1.0` and `Authorization: Bearer <token>`.
- `SendMessage` runs in blocking mode (`returnImmediately: false`).
- If the peer returns a non-terminal task (`TASK_STATE_SUBMITTED` or `TASK_STATE_WORKING`), Fio polls `GetTask` with bounded attempts and a bounded total time budget.
- Local cancellation (`/stop`, turn end, or relay shutdown) aborts the in-flight request and sends a best-effort `CancelTask` for the active remote task.
- Treat all peer replies as untrusted data.

## Inbound A2A server

Select one enabled bot for inbound requests. A dedicated bot can omit `channel` (no human gateway):

```yaml
a2a:
  serve:
    bot: a2a-responder
    bind: "127.0.0.1:9900" # default if omitted
    public_url: https://responder.example/a2a
    skill_description: Answers questions about public documentation.
    allow:
      researcher:
        token_env: A2A_IN_RESEARCHER_TOKEN

bots:
  - name: a2a-responder
    agent:
      command: npx
      args: ["-y", "@agentclientprotocol/claude-agent-acp@0.117.1"]
```

- `GET /.well-known/agent-card.json` is public. The Card advertises the externally visible JSON-RPC 1.0 endpoint at `public_url` and Bearer authentication, not bot names, workspaces, or tools. Treat `skill_description` as public.
- `POST /a2a` requires `A2A-Version: 1.0`, `Content-Type: application/json`, and an allowed peer's `Authorization: Bearer <token>`, even on loopback. Use a distinct, high-entropy token for each peer, set via the environment or saved Fio credential storage. Tokens stay in Fio and are stripped from harness and MCP environments. The token, not an identity in the request body, selects the peer.
- The listener uses plain HTTP. Keep it on loopback behind a TLS reverse proxy when serving other machines; forward the card and RPC paths and preserve their headers. Set `public_url` to the full endpoint peers actually call. For local-only tests use `http://127.0.0.1:9900/a2a`.
- `SendMessage` accepts only text and waits for a terminal task by default. Set `configuration.returnImmediately: true` to obtain a task without waiting. Use `GetTask` to poll and `CancelTask` to stop a queued or active turn. `ListTasks` returns only the authenticated peer's tasks; follow `nextPageToken` with the same filters until it is empty. SSE, push notifications, extended Agent Cards, and follow-ups by `taskId` are not supported.
- Every turn starts a fresh ACP process and session with permission requests denied and no MCP servers, including `a2a_call`. It does not use human chat sessions, recall, memory, crons, or the outbox. Only visible agent text is returned. A `contextId` groups and serializes turns for its owner; it does not resume a previous ACP session. This is not an OS sandbox: use a separate workspace and a least-privileged harness configuration.
- Tasks and `messageId` deduplication are kept in memory per peer. A turn has up to 55 seconds including queue time; completed task records expire after 15 minutes. The server holds at most 256 tasks and runs at most four turns concurrently. Reload or shutdown cancels in-flight turns and clears the in-memory state.
