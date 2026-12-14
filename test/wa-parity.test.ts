import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { prompts, withDir } from "./helpers.js";
import { fixture, owner, other } from "./wa-fixture.js";
for (const command of [
  "/start",
  "/help",
  "/crons once 1 local",
  "/model",
  "/thinking",
  "/harness",
])
  test("official WA local " + command, () =>
    withDir("wac-", async (dir) => {
      const f = fixture(dir);
      const h = await f.start();
      try {
        const reply = await h.say(command);
        assert.equal(prompts(dir).length, 0);
        assert.ok(reply);
        assert.doesNotMatch(reply, /Telegram/i);
        assert.equal(await h.say(command, other), "");
        assert.deepEqual(f.to, [owner]);
        assert.equal(f.payloads[0].context, undefined);
      } finally {
        await h.close();
      }
    }),
  );

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { McpServerStdio } from "@agentclientprotocol/sdk/unstable";
import { readAgentLog, promptText } from "./helpers.js";
import { createSchedule } from "../src/schedule/schedules.js";
async function waitFor(ok: () => boolean, ms = 6000) {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await delay(30);
  assert.ok(ok());
}
test("WA private memory, usage, new and stop stay local", () =>
  withDir("wac-", async (dir) => {
    const f = fixture(dir);
    const h = await f.start();
    try {
      for (const kind of ["profile", "durable", "daily"])
        assert.match(
          await h.say("/remember " + kind + " Synthetic " + kind),
          /Saved/,
        );
      for (const opt of ["", " status", " profile", " digest"])
        assert.match(await h.say("/memory" + opt), /Automatic memory on/);
      assert.equal(prompts(dir).length, 0);
      await h.say("marigold USAGE");
      const result = await h.say("/recall user marigold");
      assert.match(result, /marigold/);
      assert.match(await h.say("/recall assistant marigold"), /marigold/);
      const key = result.match(/#\d+/);
      assert.ok(key);
      assert.match(await h.say("/recall " + key[0]), /marigold/);
      assert.match(await h.say("/forget marigold"), /Removed/);
      assert.doesNotMatch(await h.say("/recall marigold"), /marigold/);
      assert.match(await h.say("/memory off"), /paused/);
      await h.say("opaque");
      assert.match(await h.say("/memory on"), / on/);
      assert.doesNotMatch(await h.say("/recall opaque"), /opaque/);
      assert.match(await h.say("/recall clear"), /Removed/);
      assert.match(await h.say("/forget all"), /Removed/);
      assert.match(await h.say("/status"), /Harness:/);
      assert.match(await h.say("/telemetry 24"), /usage|turn|token/i);
      assert.match(await h.say("/telemetry 169"), /168/);
      assert.equal(prompts(dir).length, 2);
      assert.match(await h.say("/new"), /New session/);
      await h.poll("SLOW");
      await waitFor(() =>
        prompts(dir).some((x) => promptText(x).includes("SLOW")),
      );
      assert.match(await h.say("/stop"), /Stopped/);
    } finally {
      await h.close();
    }
  }));
test("WA real scheduler interval, restart, manual management, no Telegram inheritance", () =>
  withDir("wac-", async (dir) => {
    const f = fixture(dir);
    let h = await f.start();
    try {
      assert.match(await h.say("/crons once 1 **literal**"), /Scheduled #1/);
      assert.match(
        await h.say("/crons agent once 1 **inspect**"),
        /Scheduled #2/,
      );
      assert.match(
        await h.say("/crons agent cron UTC 0 8 * * * | sample"),
        /Scheduled #3/,
      );
      assert.match(await h.say("/crons pause 3"), /paused/);
      assert.match(await h.say("/crons edit 3 revised"), /revised/);
      assert.doesNotMatch(await h.say("/crons resume 3"), /paused/);
      assert.match(await h.say("/crons cancel 3"), /Cancelled/);
      createSchedule(
        h.store,
        { bot: "test", chat_id: "42", timezone: "UTC" },
        "tg-private",
        { afterMinutes: 1 },
        0,
      );
      h.store.enqueue("test", "42", "tg-out", undefined, 0, 4);
      await h.close();
      h = await f.start();
      assert.doesNotMatch(await h.say("/crons list"), /tg-private/);
      f.advance();
      const n = f.texts.length;
      await waitFor(() => f.texts.length >= n + 2, 23000);
      await Promise.all([h.relay.tick(), h.relay.tick()]);
      await h.relay.idle();
      assert.deepEqual(f.texts.slice(n), [
        "**literal**",
        "reply 1 to: *inspect*",
      ]);
      assert.match(promptText(prompts(dir)[0]!), /fio · whatsapp/);
      assert.ok(
        h.store.get("SELECT 1 FROM schedules WHERE bot='test' AND id=4"),
      );
      assert.ok(
        h.store.get(
          "SELECT 1 FROM outbox WHERE bot='test' AND state='pending'",
        ),
      );
      assert.match(await h.say("/crons history 1"), /sent/);
      assert.match(await h.say("/crons history"), /succeeded.*sent/);
      assert.ok(f.to.every((x) => x === owner));
    } finally {
      await h.close();
    }
  }));
for (const status of ["completed", "failed"])
  test("WA scheduled #48 " + status, () =>
    withDir("wac-", async (dir) => {
      const c = (text: string) => ({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
      const f = fixture(dir, {
        FAKE_UPDATES: JSON.stringify([
          c("progress"),
          {
            sessionUpdate: "tool_call",
            toolCallId: "one",
            title: "fixture",
            status,
          },
          c("NOT"),
          c("HING"),
        ]),
      });
      const h = await f.start();
      try {
        await h.say("/crons agent once 5 check");
        const response = await h.say("/crons run 1");
        assert.match(response, /Queued/);
        assert.doesNotMatch(response, /progress|NOTHING/);
        const history = await h.say("/crons history 1");
        assert.match(history, status === "completed" ? /silent/ : /failed/);
        assert.doesNotMatch(history, /progress|NOTHING/);
        assert.equal(
          f.texts.filter((x) => x.includes("failed.")).length,
          status === "failed" ? 1 : 0,
        );
      } finally {
        await h.close();
      }
    }),
  );
test("WA approval and scoped stdio MCP grant", () =>
  withDir("wac-", async (dir) => {
    const f = fixture(dir);
    const h = await f.start();
    const client = new Client({ name: "fixture", version: "1" });
    try {
      await h.poll("PERMISSION");
      await waitFor(() => f.texts.some((x) => x.includes("/approve ")));
      await h.poll("1", other);
      const servers = readAgentLog(dir).find((x) => x.method === "session/new")!
        .params.mcpServers as McpServerStdio[];
      const server = servers.find((x) => x.name === "fio-schedule")!;
      assert.ok(server);
      assert.deepEqual(server.env, []);
      await client.connect(
        new StdioClientTransport({
          command: server.command,
          args: server.args,
          stderr: "pipe",
        }),
      );
      const call = (name: string, args = {}) =>
        client.callTool({ name: "schedule_" + name, arguments: args });
      assert.ok(
        (await call("create", { chatId: "42", text: "spoof", afterMinutes: 1 }))
          .isError,
      );
      assert.match(
        JSON.stringify(
          await call("create", { text: "notice", afterMinutes: 1 }),
        ),
        /Scheduled/,
      );
      assert.match(
        JSON.stringify(
          await call("agent_create", { prompt: "task", afterMinutes: 1 }),
        ),
        /Scheduled/,
      );
      assert.match(JSON.stringify(await call("list")), /notice/);
      assert.match(
        JSON.stringify(await call("cancel", { id: 1 })),
        /Cancelled/,
      );
      const token = f.texts[0].match(/\/approve ([a-f0-9]+)/)?.[1];
      assert.ok(token);
      assert.equal(
        f.texts[0],
        [
          "*Approval needed*",
          "```",
          "Run `rm -rf build`",
          "```",
          "",
          "1. Allow once",
          "2. Always allow",
          "3. Reject",
          "",
          "/approve " + token + " <number>",
          "/stop to cancel",
        ].join("\n"),
      );
      await h.poll("1");
      await h.poll("/approve deadbeef 1");
      assert.match(await h.say("/approve " + token + " 3"), /selected reject/);
      assert.match(await h.say("/approve " + token + " 1"), /expired/i);
      assert.ok((await call("list")).isError);
      f.advance();
      await h.relay.tick();
      assert.equal(f.texts.at(-1), "reply 1 to: task");
    } finally {
      await client.close();
      await h.close();
    }
  }));

test("WA ownership: revocation before execution, delivery and shared denial", () =>
  withDir("wac-", async (dir) => {
    const f = fixture(dir);
    const h = await f.start();
    try {
      await h.say("/crons once 1 blocked");
      await h.say("/crons agent once 1 blocked");
      const row = h.store.get<{ bot: string }>("select bot from schedules")!;
      h.store.enqueue(row.bot, owner, "pending-private", undefined, 0, 1);
      const n = f.texts.length;
      f.config.allowedUsers.push(other);
      f.advance();
      await h.relay.tick();
      await h.relay.idle();
      assert.equal(f.texts.length, n);
      assert.equal(prompts(dir).length, 0);
      assert.equal(await h.say("/crons", owner), "");
      f.config.allowedUsers.push(owner);
      for (const cmd of [
        "/start",
        "/help",
        "/crons",
        "/memory",
        "/model",
        "/thinking",
        "/harness",
        "/status",
        "/telemetry",
        "/stop",
        "/new",
        "/recall x",
        "/remember daily x",
        "/forget all",
      ])
        assert.equal(await h.say(cmd), "");
      assert.equal(prompts(dir).length, 0);
    } finally {
      await h.close();
    }
  }));
test("WA pacing: retry rejected send, never repeat ambiguous scheduled delivery", () =>
  withDir("wac-", async (dir) => {
    const f = fixture(dir);
    f.config.retryAmbiguousSends = true;
    const h = await f.start();
    try {
      await h.say("/crons once 1 report");
      f.failures.push(429, 500);
      f.advance();
      await h.relay.tick();
      await h.relay.tick();
      assert.equal(f.texts.filter((x) => x === "report").length, 2);
      assert.match(await h.say("/crons history 1"), /uncertain/);
    } finally {
      await h.close();
    }
  }));
test("WA stale approval command cannot go to a model", () =>
  withDir("wac-", async (dir) => {
    const f = fixture(dir);
    const h = await f.start();
    try {
      assert.match(await h.say("/approve deadbeef 1"), /expired/i);
      assert.equal(prompts(dir).length, 0);
    } finally {
      await h.close();
    }
  }));

import { TELEGRAM_COMMANDS } from "../src/channels/telegram.js";
test("WA inventory matches Telegram, no slash control sent to ACP", () =>
  withDir("wac-", async (dir) => {
    const f = fixture(dir);
    const h = await f.start();
    try {
      const help = await h.say("/start");
      assert.equal(await h.say("/help"), help);
      for (const { command } of TELEGRAM_COMMANDS)
        assert.ok(help.includes("/" + command), command);
      assert.match(await h.say("/telemetry"), /usage|turn|token/i);
      assert.match(await h.say("/stop"), /Nothing to stop/);
      assert.match(await h.say("/memory status"), /Automatic/);
      assert.equal(prompts(dir).length, 0);
    } finally {
      await h.close();
    }
  }));
test("WA timing: list, reschedule, manual run and scoped history", () =>
  withDir("wac-", async (dir) => {
    const f = fixture(dir);
    const h = await f.start();
    try {
      assert.match(
        await h.say("/crons cron UTC 0 9 * * * | lunch"),
        /Scheduled/,
      );
      assert.match(await h.say("/crons time 1 30"), /once/);
      assert.match(await h.say("/crons run 1"), /lunch/);
      assert.match(await h.say("/crons history 1"), /sent/);
      assert.match(await h.say("/crons list"), /lunch/);
      assert.match(await h.say("/crons cancel 1"), /Cancelled/);
      assert.match(await h.say("/crons"), /No schedules/);
      assert.equal(prompts(dir).length, 0);
    } finally {
      await h.close();
    }
  }));
test("WA key rotation never adopts pending schedules with the same chat id", () =>
  withDir("wac-", async (dir) => {
    const f = fixture(dir);
    let h = await f.start();
    try {
      await h.say("/crons agent once 1 old-task");
      const scope = h.store.get<{ bot: string }>("SELECT bot FROM schedules")!;
      h.store.enqueue(scope.bot, owner, "old-delivery", undefined, 0, 1);
      await h.close();
      f.advance();
      const n = f.texts.length;
      h = await f.start("replacement");
      assert.match(await h.say("/crons"), /No schedules/);
      await h.relay.tick();
      assert.doesNotMatch(f.texts.slice(n).join(" "), /old-task|old-delivery/);
      assert.equal(prompts(dir).length, 0);
    } finally {
      await h.close();
    }
  }));
test("WA no persistence on explicit temporary opt out", () =>
  withDir("wac-", async (dir) => {
    const f = fixture(dir);
    const h = await f.start();
    try {
      assert.match(
        await h.say(
          "/remember durable amberfish, sem salvar na memória permanente",
        ),
        /unavailable/,
      );
      assert.doesNotMatch(await h.say("/recall amberfish"), /amberfish/);
      assert.equal(prompts(dir).length, 0);
    } finally {
      await h.close();
    }
  }));

test("WA textual model and thinking lists, explicit values and reset", () =>
  withDir("wac-", async (dir) => {
    const f = fixture(dir);
    const h = await f.start();
    try {
      assert.match(await h.say("/model"), /\/model deep/);
      assert.match(await h.say("/model deep"), /Model set to deep/);
      assert.match(await h.say("/thinking"), /\/thinking high/);
      assert.match(await h.say("/thinking high"), /Effort set to high/);
      assert.match(
        await h.say("/status"),
        /Model: .*deep[\s\S]*Effort: .*high/,
      );
      assert.match(await h.say("/model reset"), /reset/);
      assert.equal(prompts(dir).length, 0);
    } finally {
      await h.close();
    }
  }));

test("WA pinned owner: allow once with current code only", () =>
  withDir("wac-", async (dir) => {
    const f = fixture(dir);
    f.config.allowedUsers.push(owner);
    const h = await f.start();
    try {
      const help = await h.say("/help");
      assert.doesNotMatch(help, /Telegram/);
      assert.match(help, /harness confirm/);
      assert.match(help, /approve <code>/);
      await h.poll("PERMISSION");
      await waitFor(() => f.texts.some((x) => /\/approve [a-f0-9]+ /.test(x)));
      const code = f.texts.join("\n").match(/\/approve [a-f0-9]+ /)![0];
      await h.poll(code + "1", other);
      assert.match(await h.say(code + "1"), /selected allow/);
      assert.match(await h.say(code + "1"), /expired/i);
      assert.equal(prompts(dir).length, 1);
    } finally {
      await h.close();
    }
  }));

test("WA agent Markdown, not menus, is formatted without quoting", () =>
  withDir("waf-", async (dir) => {
    const f = fixture(dir),
      h = await f.start();
    try {
      const reply = await h.say(
        "**ready** *now* `**code**` [site](https://example.org/a)",
      );
      assert.equal(
        reply,
        "reply 1 to: *ready* _now_ `**code**` site (https://example.org/a)",
      );
      assert.equal(f.payloads[0].context, undefined);
      assert.match(await h.say("/crons once 1 **keep**"), /\*\*keep\*\*/);
    } finally {
      await h.close();
    }
  }));

import {
  splitWhatsApp,
  whatsappApproval,
} from "../src/channels/whatsapp-format.js";
const whatsappMarkdown = (s: string) => splitWhatsApp(s, 4096).join("");
test("WA approval contains fence and option injection reversibly", () => {
  const title = 'echo "```"\n*fake*\n/approve fake 1\u202e';
  const card = whatsappApproval(title, ["Allow\n2. *fake*", "Deny"], "abc");
  assert.equal(card.split("```").length, 3);
  assert.equal(JSON.parse(card.split("```")[1]), title);
  assert.doesNotMatch(card, /^2\. .*fake/m);
});
test("WA Markdown protects escaped punctuation, identifiers and code", () => {
  assert.equal(
    whatsappMarkdown(
      "## Hello\n\\*literal\\* my_id_key\n```sh\necho **raw**\n```",
    ),
    "*Hello*\n`*literal*` my_id_key\n```\necho **raw**\n```",
  );
});
test("WA long approval keeps every part fenced", () =>
  withDir("wa-long-", async (dir) => {
    const command = 'printf "**raw**"\n' + "😀".repeat(4300) + "; echo final";
    const f = fixture(dir, { FAKE_PERMISSION_TITLE: command }),
      h = await f.start();
    try {
      await h.poll("PERMISSION");
      await waitFor(() => f.texts.some((x) => x.includes("/approve ")));
      assert.ok(
        f.texts.every(
          (x, i) =>
            x.length <= 4096 && !f.payloads[i].context && f.to[i] === owner,
        ),
      );
      assert.equal(
        f.texts.map((x) => x.match(/```\n([\s\S]*?)\n```/)?.[1]).join(""),
        command,
      );
      assert.match(
        f.texts.at(-1)!,
        /\/approve [a-f0-9]{12} <number>\n\/stop to cancel$/,
      );
      await h.say("/stop");
    } finally {
      await h.close();
    }
  }));
test("WA invisible characters in approvals are visible and reversible", () => {
  const title = "echo a\u200bb\u2060c";
  const card = whatsappApproval(title, ["allow\u200b"], "abc");
  assert.doesNotMatch(card, /[\u200b\u2060]/);
  assert.equal(JSON.parse(card.split("```")[1]), title);
});
test("WA long URLs and identifiers are not spans", () => {
  const url = "https://example.org/a_" + "x".repeat(5000) + "_id";
  assert.equal(splitWhatsApp(url, 4096).join(""), url);
});
test("WA literal backtick sequences inside code retain every byte", () => {
  const body = "echo ```abc````def";
  const shown = whatsappMarkdown("~~~~sh\n" + body + "\n~~~~");
  assert.equal(shown.split("```").length, 3);
  assert.match(shown, /JSON escaped/);
  assert.equal(JSON.parse(shown.split("```")[1]), body);
  assert.doesNotMatch(shown, /\u200b/);
});
test("WA multipart code never posts whitespace between blocks", () => {
  const code = "x".repeat(4088);
  const md = ["```", code, "```", "```", code, "```"].join("\n");
  const parts = splitWhatsApp(md, 4096);
  assert.ok(parts.every((x) => x.trim() && x.length <= 4096));
  assert.equal(
    parts
      .flatMap((x) => [...x.matchAll(/```\n([\s\S]*?)\n```/g)].map((m) => m[1]))
      .join(""),
    code + code,
  );
});
test("WA literal escape sequences remain distinct in approval options", () => {
  const labels = whatsappApproval(
    "cmd",
    ["\\u002a", "*", "\n", "\\u000a"],
    "abc",
  )
    .split("\n")
    .filter((x) => /^\d+\. /.test(x))
    .map((x) => x.slice(3));
  assert.equal(new Set(labels).size, 4);
});
test("WA links with code labels keep their destination", () => {
  assert.equal(
    whatsappMarkdown("[`cli`](https://example.org/path)"),
    "cli (https://example.org/path)",
  );
});
test("WA repeated escaped ticks cannot create a fence", () => {
  for (const n of [3, 4, 6, 20])
    assert.doesNotMatch(whatsappMarkdown("label:" + "\\`".repeat(n)), /```/);
});
test("WA combined emphasis has balanced markers across parts", () => {
  const value = "x".repeat(5000);
  const parts = splitWhatsApp("**_" + value + "_**", 4096);
  assert.ok(
    parts.every(
      (x) => x.startsWith("*_") && x.endsWith("_*") && x.length <= 4096,
    ),
  );
  assert.equal(parts.map((x) => x.slice(2, -2)).join(""), value);
});
test("WA parenthesized bold spans stay balanced in multipart replies", () =>
  withDir("wa-bold-", async (dir) => {
    const value = "x".repeat(5000);
    const f = fixture(dir),
      h = await f.start();
    try {
      await h.say("(**" + value + "**)");
      assert.equal(f.texts.length, 2);
      assert.ok(
        f.texts.every(
          (x, i) =>
            x.length <= 4096 &&
            !f.payloads[i].context &&
            f.to[i] === owner &&
            x.split("*").length === 3,
        ),
      );
      assert.equal(
        f.texts.join("").replaceAll("*", ""),
        "reply 1 to: (" + value + ")",
      );
    } finally {
      await h.close();
    }
  }));
test("WA italic identifiers survive a chunk boundary", () => {
  const body = "my_id_" + "x".repeat(5000);
  const parts = splitWhatsApp("*" + body + "*", 4096);
  assert.ok(parts.every((x) => x.startsWith("_") && x.endsWith("_")));
  assert.equal(parts.map((x) => x.slice(1, -1)).join(""), body);
});
test("WA ignores no invisible approval modifiers", () => {
  const title = "read\u034ffile";
  const card = whatsappApproval(title, [title], "abc");
  assert.doesNotMatch(card, /\u034f/);
  assert.equal(JSON.parse(card.split("```")[1]), title);
});
test("WA leading underscore identifiers copy literally", () =>
  assert.equal(whatsappMarkdown("_private _my_id"), "_private _my_id"));
test("WA long block quotes repeat the prefix with content", () => {
  const value = "x".repeat(6000);
  const parts = splitWhatsApp("> " + value, 4096);
  assert.ok(parts.every((p) => p.startsWith("> x") && p.length <= 4096));
  assert.equal(parts.map((p) => p.slice(2)).join(""), value);
});
test("WA unpaired globs and paths copy literally", () => {
  const text = "*.txt *.md ~/.config _private `unclosed";
  assert.equal(whatsappMarkdown(text), text);
});
test("WA /model reset then a normal ACP turn both send standalone JSON", () =>
  withDir("wa-reset-", async (dir) => {
    const f = fixture(dir),
      h = await f.start();
    try {
      assert.match(await h.say("/model reset"), /reset/i);
      assert.equal(await h.say("ok"), "reply 1 to: ok");
      assert.equal(prompts(dir).length, 1);
      assert.deepEqual(
        f.payloads,
        f.texts.map((body) => ({
          messaging_product: "whatsapp",
          to: owner,
          type: "text",
          text: { body },
        })),
      );
      assert.equal(
        h.store.all("SELECT id FROM outbox WHERE reply_to IS NOT NULL").length,
        0,
      );
    } finally {
      await h.close();
    }
  }));
test("WA escaped ticks adjacent to inline code cannot form fences", () => {
  for (const text of ["\\`\\``x`", "`x`\\`\\`"])
    assert.doesNotMatch(whatsappMarkdown(text), /```/);
});
test("WA paired glob link labels remain copyable", () =>
  assert.equal(
    whatsappMarkdown("[`*.test.*`](https://example.org/path)"),
    "`*.test.*` (https://example.org/path)",
  ));
test("WA approval preserves a title containing only a hidden control", () =>
  withDir("wa-title-", async (dir) => {
    const f = fixture(dir, { FAKE_PERMISSION_TITLE: "\ufeff" }),
      h = await f.start();
    try {
      await h.poll("PERMISSION");
      await waitFor(() => f.texts.some((x) => x.includes("/approve ")));
      assert.match(f.texts[0], /\\ufeff/);
      await h.say("/stop");
    } finally {
      await h.close();
    }
  }));
test("WA escaped paired filenames are copyable", () =>
  assert.equal(
    whatsappMarkdown("\\*.test.\\* \\_private\\_.txt"),
    "`*.test.*` `_private_.txt`",
  ));
test("WA URLs with paired markers remain intact", () => {
  const url = "https://example.org/_file_/x";
  assert.equal(whatsappMarkdown("[`" + url + "`](" + url + ")"), url);
  assert.equal(whatsappMarkdown("Go " + url), "Go " + url);
});
test("WA escaped ticks around a style stay literal", () =>
  assert.equal(whatsappMarkdown("\\`**bold**\\`"), "`\u200b*bold*`\u200b"));
test("WA prioritizes verbatim code over nested quote markers", () =>
  assert.equal(
    whatsappMarkdown("> ```sh\n> echo x\n> echo y\n> ```"),
    "```\necho x\necho y\n```",
  ));
test("WA heading links and emphasis adjacent to parenthesized URLs", () => {
  const url = "https://example.org/path_(x)";
  assert.equal(
    whatsappMarkdown("(" + url + ")**bold**"),
    "(" + url + ")*bold*",
  );
  assert.equal(whatsappMarkdown("## " + url), "*" + url + "*");
});
test("WA escaped repeated delimiters remain one literal", () => {
  for (const mark of ["**", "***", "__", "~~"]) {
    const escaped = Array.from(mark, (c) => "\\" + c).join("");
    assert.equal(
      whatsappMarkdown(escaped + "literal" + escaped),
      "`" + mark + "literal" + mark + "`",
    );
  }
});
test("WA adjacent literal and emphasis markers cannot coalesce", () => {
  assert.equal(whatsappMarkdown("\\***bold**\\*"), "*\u200b*bold*\u200b*");
  assert.equal(whatsappMarkdown("\\_*italic*\\_"), "_\u200b_italic_\u200b_");
});
