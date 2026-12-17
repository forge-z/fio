# Outbound A2A peers

Fio can call remote Agent2Agent (A2A) 1.0 peers over JSON-RPC/HTTPS using the built-in `fio-a2a` MCP server, which exposes a single tool: `a2a_call(peer, message, conversation?)`.

No inbound A2A port is opened. Outbound A2A is strictly opt-in per peer and per bot.

## Configuration

Declare peers under top-level `a2a.peers` in `fio.yaml` and grant specific peers to individual bots with `a2a_peers`:

```yaml
a2a:
  peers:
    researcher:
      card_url: https://researcher.example/.well-known/agent-card.json
      endpoint: https://researcher.example/a2a
      token_env: A2A_RESEARCHER_TOKEN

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

- `card_url` and `endpoint` must be public HTTPS URLs on port 443 without user info, query strings, or fragments.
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
