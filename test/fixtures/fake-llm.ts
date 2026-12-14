#!/usr/bin/env node
/**
 * Scripted OpenAI-compatible chat completions endpoint on 127.0.0.1 for
 * Pi tests. No real model, no network beyond loopback.
 *
 * The latest user message lists probes as `PROBE <server> <nonce>` lines.
 * For each probe, in order, the fake model:
 * 1. calls `mcp__<server>__fake_probe({nonce})` when that tool is declared;
 * 2. otherwise calls `tool_search` once for it, when that tool is declared;
 * 3. otherwise skips it.
 * A probe is attempted at most once, whatever the tool result was. When no
 * probe is left it answers `RESULTS:` followed by every tool result text.
 *
 * Usage: fake-llm.ts <requests.jsonl> <port-file>
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";

const [log, portFile] = process.argv.slice(2);
if (!log || !portFile) throw new Error("Usage: fake-llm.ts <log> <port-file>");

type Message = {
  role: string;
  content?: unknown;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
};
type Tool = {
  function: { name: string; parameters?: { properties?: object } };
};

const text = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .map((part) =>
            part && typeof part === "object" && "text" in part
              ? String(part.text)
              : "",
          )
          .join("")
      : "";

function decide(messages: Message[], tools: Tool[]) {
  const names = new Set(tools.map((tool) => tool.function.name));
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const probes = [...text(lastUser?.content).matchAll(/PROBE (\S+) (\S+)/g)];
  const start = messages.lastIndexOf(lastUser!);
  const calls = messages
    .slice(start)
    .flatMap((m) => m.tool_calls ?? [])
    .map((call) => ({
      name: call.function.name,
      args: call.function.arguments,
    }));
  for (const [, server, nonce] of probes) {
    const tool = `mcp__${server}__fake_probe`;
    if (calls.some((c) => c.name === tool && c.args.includes(nonce))) continue;
    if (names.has(tool)) return { tool, args: { nonce } };
    const searched = calls.some(
      (c) => c.name === "tool_search" && c.args.includes(server),
    );
    if (!searched && names.has("tool_search")) {
      const schema = tools.find((t) => t.function.name === "tool_search");
      const keys = Object.keys(schema?.function.parameters?.properties ?? {});
      const key = keys.includes("query") ? "query" : (keys[0] ?? "query");
      return { tool: "tool_search", args: { [key]: `${server} fake_probe` } };
    }
  }
  const results = messages
    .slice(start)
    .filter((m) => m.role === "tool")
    .map((m) => text(m.content));
  return { reply: `RESULTS: ${results.join(" | ") || "none"}` };
}

let counter = 0;
function send(res: ServerResponse, chunks: object[]) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
  });
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  res.end("data: [DONE]\n\n");
}

const http = createServer((req, res) => {
  const body: Buffer[] = [];
  req.on("data", (chunk: Buffer) => body.push(chunk));
  req.on("end", () => {
    let parsed: { messages?: Message[]; tools?: Tool[]; model?: string } = {};
    try {
      parsed = JSON.parse(Buffer.concat(body).toString("utf8"));
    } catch {
      // Logged as an empty request below.
    }
    if (!req.url?.endsWith("/chat/completions")) {
      appendFileSync(log, JSON.stringify({ url: req.url }) + "\n");
      res.writeHead(404).end();
      return;
    }
    const messages = parsed.messages ?? [];
    const tools = parsed.tools ?? [];
    const decision = decide(messages, tools);
    appendFileSync(
      log,
      JSON.stringify({
        url: req.url,
        tools: tools.map((t) => t.function.name),
        decision,
      }) + "\n",
    );
    const id = `chatcmpl-${++counter}`;
    const base = {
      id,
      object: "chat.completion.chunk",
      created: 0,
      model: parsed.model ?? "fake",
    };
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
    if ("reply" in decision)
      send(res, [
        {
          ...base,
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: decision.reply },
              finish_reason: null,
            },
          ],
        },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { ...base, choices: [], usage },
      ]);
    else
      send(res, [
        {
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${counter}`,
                    type: "function",
                    function: {
                      name: decision.tool,
                      arguments: JSON.stringify(decision.args),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        },
        {
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        },
        { ...base, choices: [], usage },
      ]);
  });
});
http.listen(0, "127.0.0.1", () => {
  const address = http.address();
  if (address && typeof address === "object")
    writeFileSync(portFile, String(address.port));
});
const stop = () => http.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
