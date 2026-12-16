import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { TelegramChannel } from "../src/channels/telegram.js";
import { formatMarkdown } from "../src/channels/telegram-format.js";
import { Relay } from "../src/relay.js";
import { ScheduledOutput } from "../src/schedule/agent-output.js";
import {
  createSchedule,
  recentAgentHistory,
} from "../src/schedule/schedules.js";
import { Store } from "../src/store.js";
import { fakeBot, prompts, T0, withDir } from "./helpers.js";

const call = {
  sessionUpdate: "tool_call",
  toolCallId: "a",
  title: "Synthetic action",
  status: "in_progress",
};
const done = {
  sessionUpdate: "tool_call_update",
  toolCallId: "a",
  status: "completed",
};
const report = "Everything was sent.";
const editorial = [
  "## A semana em tecnologia",
  "A edição desta semana reúne uma análise das novas regras de transparência para plataformas digitais e uma entrevista sobre como pequenas redações investigam desinformação. A comparação mostra por que os dados de alcance precisam vir acompanhados de contexto.",
  "| Artigo | Leitura estimada |",
  "| --- | --- |",
  "| O futuro das plataformas | 12 minutos |",
  "| Como se verifica uma imagem | 8 minutos |",
  "Vale começar pela entrevista: ela explica como uma fonte independente pode confirmar o local de uma fotografia sem repetir as afirmações da publicação original.",
  "A análise principal mostra como a circulação de uma notícia varia quando o público encontra a matéria pela busca ou pela página inicial. As autoras comparam metodologias e discutem o que as publicações podem aprender com comunidades que já mantêm arquivos independentes.",
  "Por fim, a coluna de leitura recomenda consultar a metodologia junto com as tabelas. Cada linha é uma observação sobre o material publicado; não é uma previsão de audiência nem uma medida do impacto futuro.",
].join("\n\n");
const englishReport = [
  "## The weekly editorial review",
  "The latest edition looks at what happens when cities make public datasets easier to inspect. Its opening essay compares transit agencies that publish complete route histories with agencies that offer only current maps. The examples show why a consistent update cadence can matter as much as the file format.",
  "The companion feature follows a library looking back at twenty years of community newsletters. The librarians describe how they dealt with gaps in coverage and explain which inferences readers can reasonably draw from the surviving material.",
  "| Article | Reading time |\n| --- | --- |\n| Reading the old routes | 14 minutes |\n| Keeping the neighborhood archive | 9 minutes |",
  "Start with the library feature for a practical example. The essay offers more detail about publication schedules and the decisions that make long-running records easier to compare.",
].join("\n\n");
const chunk = (text: string, messageId?: string) => ({
  messageId,
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text },
});
const read = {
  ...call,
  name: "read",
  kind: "read",
  title: "PRIVATE",
  rawInput: { path: "/tmp/PRIVATE", limit: 2 },
  locations: [{ path: "/tmp/PRIVATE" }],
};
const attempts = [
  chunk("progress"),
  { ...read, status: "pending", rawInput: {} },
  { ...read, sessionUpdate: "tool_call_update", name: undefined },
  {
    ...done,
    status: "failed",
    rawOutput: { content: [{ type: "text", text: "PRIVATE" }] },
  },
  chunk("checking"),
];
const retry = { ...read, toolCallId: "b" };
const complete = {
  ...done,
  toolCallId: "b",
  rawOutput: {
    structuredContent: "PRIVATE",
    content: [{ type: "text", text: "PRIVATE" }],
  },
};
const diagnostics: Record<string, string> = {
  failed: "execution failed",
  denied: "permission denied",
  unfinished: "execution unfinished",
  "late completion after failure": "execution failed",
  "parallel unfinished": "execution unfinished",
  "MCP error": "result rejected",
  mixed: "execution failed",
  "MCP partial": "partial result",
  "MCP negative result": "result rejected",
  "no final after failure": "execution failed",
};
const adverse = new Set([
  "read retry",
  "other read",
  "failed",
  "late completion after failure",
  "MCP error",
  "mixed",
  "MCP partial",
  "MCP negative result",
  "wrapped MCP rejection",
  "completed with structured error",
  "Bash alternative",
  "TypeError then processing",
  "multiple failures",
  "English editorial",
]);
const failure = { ...done, status: "failed" };
// Plain ACP events from the Codex ACP 2.16.1 MCP reporter/renderer shape.
const codexLookup = (toolCallId: string, args: object) => ({
  ...call,
  toolCallId,
  kind: "execute",
  title: "mcp.github.getContent",
  _meta: { is_mcp_tool_call: true },
  rawInput: { server: "github", tool: "getContent", arguments: args },
});
const invalidLookup = codexLookup("a", { owner: "demo" });
const correctedLookup = codexLookup("b", { owner: "demo", path: "index.md" });

for (const [name, updates, final = true] of [
  ["read retry", [...attempts, retry, complete]],
  [
    "read retry silent",
    [...attempts, retry, complete, chunk("NOTHING")],
    false,
  ],
  [
    "other read",
    [
      ...attempts,
      { ...retry, rawInput: { path: "/tmp/PRIVATE", limit: 3 } },
      complete,
    ],
  ],
  ["failed", [call, { ...done, status: "failed" }]],
  [
    "Codex editorial",
    [
      chunk("Vou verificar as fontes.", "progress"),
      invalidLookup,
      {
        ...done,
        status: "failed",
        rawInput: invalidLookup.rawInput,
        rawOutput: {
          result: null,
          error: {
            message: "Missing required argument path; SYNTHETIC_SECRET",
          },
        },
      },
      correctedLookup,
      {
        ...done,
        toolCallId: "b",
        rawInput: correctedLookup.rawInput,
        rawOutput: {
          error: null,
          result: {
            _meta: null,
            content: [{ type: "text", text: "Edition available" }],
            structuredContent: { count: 12 },
          },
        },
      },
      chunk(editorial, "final"),
    ],
    false,
  ],
  [
    "Bash alternative",
    [
      { ...call, kind: "execute", title: "Bash command" },
      { ...done, rawOutput: { exit_code: 1, output: "command not found" } },
      retry,
      complete,
    ],
  ],
  [
    "TypeError then processing",
    [
      call,
      { ...failure, rawOutput: "TypeError: object could not be processed" },
      retry,
      complete,
    ],
  ],
  [
    "multiple failures",
    [call, failure, retry, { ...failure, toolCallId: "b" }],
  ],
  ["no final after failure", [call, failure], false],
  [
    "wrapped MCP rejection",
    [call, { ...done, rawOutput: { error: null, result: { isError: true } } }],
  ],
  [
    "completed with structured error",
    [call, { ...done, rawOutput: { error: { message: "Lookup failed" } } }],
  ],
  [
    "English editorial",
    [call, failure, retry, complete, chunk(englishReport)],
    false,
  ],
  ["terminal interruption", [call, failure, chunk(editorial)], false],
  [
    "duplicate out of order",
    [done, call, done, chunk("Normal result.", "final"), done, call],
    false,
  ],
  ["denied", []],
  ["unfinished", [call]],
  ["missing access", []],
  [
    "late completion after failure",
    [call, { ...done, status: "failed" }, done],
  ],
  ["parallel unfinished", [call, { ...call, toolCallId: "b" }, done]],
  ["MCP error", [call, { ...done, rawOutput: { isError: true } }]],
  [
    "mixed",
    [
      call,
      { ...call, toolCallId: "b" },
      { ...done, status: "failed" },
      { ...done, toolCallId: "b" },
    ],
  ],
  [
    "MCP partial",
    [call, { ...done, rawOutput: { structuredContent: { partial: true } } }],
  ],
  [
    "MCP negative result",
    [call, { ...done, rawOutput: { structuredContent: { success: false } } }],
  ],
  [
    "pending update without initial call",
    [chunk(report), { ...done, status: "pending" }, done],
    false,
  ],
  [
    "split claim",
    [call, chunk("I cannot confirm that ", "m"), done, chunk(report, "m")],
    false,
  ],
  [
    "split marker",
    [call, chunk("Do not reply with ", "m"), done, chunk("NOTHING", "m")],
    false,
  ],
  [
    "split before call",
    [chunk("I cannot confirm that ", "m"), call, done, chunk(report, "m")],
    false,
  ],
  ["premature report", [call, chunk(report), done], false],
  ["premature silence", [call, chunk("NOTHING"), done], false],
  [
    "overlapping calls with premature report",
    [
      call,
      { ...call, toolCallId: "b" },
      done,
      chunk(report),
      { ...done, toolCallId: "b" },
    ],
    false,
  ],
  [
    "completed",
    [
      call,
      chunk("Checking…", "p"),
      done,
      chunk("More progress", "p"),
      chunk(report, "final"),
    ],
    false,
  ],
] as const satisfies readonly (readonly [
  string,
  readonly object[],
  boolean?,
])[])
  test("scheduled affirmative report after " + name, () =>
    withDir("fio-reliable-", async (dir) => {
      const file = join(dir, "runs.sqlite");
      const store = new Store(file);
      const texts: string[] = [];
      const channel = new TelegramChannel({
        botName: "test",
        token: "123:synthetic",
        allowedUserIds: [42],
        store,
        autoPoll: false,
        fetchImpl: async (url, init) => {
          if (String(url).endsWith("/setMyCommands"))
            return Response.json({ ok: true, result: true });
          assert.match(String(url), /\/sendMessage$/);
          texts.push(JSON.parse(String(init?.body)).text);
          return Response.json({ ok: true, result: { message_id: 1 } });
        },
      });
      const relay = new Relay({
        bot: fakeBot(
          dir,
          name === "missing access"
            ? {
                mcpServers: [
                  {
                    name: "synthetic",
                    command: "unused",
                    args: [],
                    env: { KEY: "${MISSING}" },
                  },
                ],
              }
            : {},
          {
            FAKE_AGENT_INFO:
              name === "Codex editorial" || name === "wrapped MCP rejection"
                ? "@agentclientprotocol/codex-acp@2.16.1"
                : "openma-pi-acp@0.1.9",
            FAKE_PROBE_PERMISSION: name === "denied" ? "1" : "",
            FAKE_INCOMPLETE: name === "terminal interruption" ? "1" : "",
            FAKE_UPDATES: JSON.stringify([
              ...updates,
              ...(final ? [chunk(report)] : []),
            ]),
          },
        ),
        store,
        channel,
        env: {},
        now: () => T0 + 60000,
      });
      try {
        await relay.start();
        createSchedule(
          store,
          { bot: "test", chat_id: "42", timezone: "UTC" },
          "Synthetic task",
          { afterMinutes: 1 },
          T0,
          {},
        );
        await relay.tick();
        await relay.idle();
        await relay.tick();
      } finally {
        await relay.stop();
        store.close();
      }
      const reopened = new Store(file);
      try {
        const run = reopened.get<{
          state: string;
          result: string | null;
          error: string | null;
        }>("SELECT state,result,error FROM agent_runs")!;
        if (name === "Codex editorial" || adverse.has(name)) {
          const body =
            name === "Codex editorial"
              ? editorial
              : name === "English editorial"
                ? englishReport
                : report;
          assert.equal(run.state, "unverified");
          assert.equal(run.result, body);
          assert.equal(texts.length, 1);
          assert.match(texts[0], /report is unverified/i);
          assert.ok(texts[0].endsWith(formatMarkdown(body).text));
          assert.doesNotMatch(texts[0], /SYNTHETIC_SECRET|Vou verificar/);
          const scope = { bot: "test", chat_id: "42", timezone: "UTC" };
          const [entry] = recentAgentHistory(reopened, scope);
          assert.equal(entry.delivery, "sent");
          assert.equal(entry.result, body);
          assert.ok(entry.session_id);
          assert.doesNotMatch(
            JSON.stringify(entry),
            /SYNTHETIC_SECRET|Vou verificar/,
          );
          assert.deepEqual(
            recentAgentHistory(reopened, { ...scope, bot: "other" }),
            [],
          );
          assert.deepEqual(
            recentAgentHistory(reopened, { ...scope, chat_id: "99" }),
            [],
          );
        } else if (name === "completed" || name === "duplicate out of order") {
          assert.equal(run.state, "succeeded");
          assert.match(run.result!, /agent report.*unverified/i);
          assert.equal(
            run.result,
            "Agent report (external effects unverified)\n\n" +
              (name === "completed" ? report : "Normal result."),
          );
          assert.deepEqual(texts, [run.result]);
        } else {
          assert.equal(run.state, "failed");
          assert.equal(run.result, null);
          assert.ok(run.error);
          if (name === "read retry silent") {
            assert.equal(run.error, "Scheduled read tool: execution failed.");
            assert.deepEqual(texts, [
              "Agent task #1 failed. Scheduled read tool: execution failed. Check /crons history.",
            ]);
          } else {
            const reason = diagnostics[name];
            if (reason) assert.equal(run.error, `Scheduled tool: ${reason}.`);
            assert.deepEqual(texts, [
              `Agent task #1 failed. ${reason ? `Scheduled tool: ${reason}. ` : ""}Check /crons history.`,
            ]);
          }
        }
        assert.deepEqual(
          reopened
            .all<{ text: string }>(
              "SELECT text FROM outbox WHERE agent_run_id=1 AND state='sent'",
            )
            .map((row) => formatMarkdown(row.text).text),
          texts,
        );
        assert.equal(prompts(dir).length, 1);
      } finally {
        reopened.close();
      }
    }),
  );

function collect(events: object[]) {
  const output = new ScheduledOutput();
  for (const event of events)
    output.accept(event as Parameters<ScheduledOutput["accept"]>[0]);
  return output;
}
test("terminal failed allows collecting a final without clearing adverse evidence", () => {
  const out = collect([read, { ...done, status: "failed" }, chunk(report)]);
  assert.equal(out.text, report);
  assert.match(out.adverseResult!, /execution failed/);
  assert.equal(out.terminalFailure, undefined);
});
test("no later report can clear adverse tool evidence", () => {
  const failed = { ...done, status: "failed" };
  for (const [name, events] of Object.entries({
    missing: [{ ...read, rawInput: undefined }, failed, retry, complete],
    missingIdentity: [{ ...read, name: undefined }, failed, retry, complete],
    masked: [read, retry].flatMap((c, i) => [
      {
        ...c,
        rawInput: { path: "[REDACTED]" },
        locations: [{ path: "/tmp/[REDACTED]" }],
      },
      i ? complete : failed,
    ]),
    wrongScope: [
      read,
      failed,
      { ...retry, _meta: { pi: { parentToolCallId: "x" } } },
      complete,
    ],
    differentLocation: [
      read,
      failed,
      { ...retry, locations: [{ path: "/other" }] },
      complete,
    ],
    parallel: [read, retry, failed, complete],
    reused: [read, failed, read, done, retry, complete],
    denied: [read, { ...failed, rawOutput: { denied: true } }, retry, complete],
    partial: [
      read,
      failed,
      retry,
      {
        ...complete,
        rawOutput: {
          ...complete.rawOutput,
          details: { truncation: { truncated: true } },
        },
      },
    ],
    pending: [read, failed, retry, complete, { ...call, toolCallId: "c" }],
    write: [{ ...read, kind: "edit" }, failed, retry, complete],
    otherFailure: [
      read,
      failed,
      retry,
      complete,
      { ...call, toolCallId: "c" },
      { ...failed, toolCallId: "c" },
    ],
    unknownInput: [
      read,
      failed,
      { ...retry, rawInput: { ...read.rawInput, scope: "other" } },
      complete,
    ],
    emptySuccess: [
      read,
      failed,
      retry,
      { ...complete, rawOutput: { content: [null] } },
    ],
    redactedResult: [
      read,
      failed,
      retry,
      { ...complete, rawOutput: { ...complete.rawOutput, redacted: true } },
    ],
  }))
    assert.ok(
      collect(events).adverseResult || collect(events).terminalFailure,
      name,
    );
});

test("duplicate initial and nonterminal updates cannot reopen a call", () => {
  const output = collect([read, read, done, read, done, chunk(report)]);
  assert.equal(output.terminalFailure, undefined);
  assert.equal(output.adverseResult, undefined);
  assert.equal(output.text, report);
});

test("native text content can complete a later call without clearing an earlier failure", () => {
  const output = collect([
    ...attempts,
    retry,
    { ...complete, rawOutput: { content: complete.rawOutput.content } },
  ]);
  assert.equal(output.terminalFailure, undefined);
  assert.match(output.adverseResult!, /execution failed/);
});
