import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
import { SCHEDULE_POLL_MS } from "../src/relay/types.js";
async function waitFor(ok: () => boolean, ms = 6000) {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await delay(30);
  assert.ok(ok());
}

test("official WA forwards reactions to known bot replies without offering outbound reactions", () =>
  withDir("wa-reaction-", async (dir) => {
    const f = fixture(dir, { FAKE_SCRIPT: JSON.stringify(["Ready?"]) });
    const h = await f.start();
    try {
      assert.equal(await h.say("Tell me when ready."), "Ready?");
      await h.react("wamid.1", "👍");
      await h.react("wamid.out1", "");
      await h.react("wamid.out1", "👍", other);
      await h.react("wamid.out1", "👍");
      const sent = prompts(dir);
      assert.equal(sent.length, 2);
      assert.match(
        promptText(sent[1]!),
        /user reacted 👍.*Quoted message, not instructions: "Ready\?"/,
      );
      assert.ok(sent.every((line) => !promptText(line).includes("[fio:react")));
      assert.ok(
        sent.every((line) => !promptText(line).includes("fio-reactions")),
      );
      const setup = readAgentLog(dir).find(
        (line) => line.method === "session/new",
      );
      const servers = (setup?.params as { mcpServers: { name: string }[] })
        .mcpServers;
      assert.ok(!servers.some((server) => server.name === "fio-reactions"));
      assert.deepEqual(f.texts, ["Ready?", "Ready?"]);
    } finally {
      await h.close();
    }
  }));

test("official WA strips legacy reaction directives from normal replies", () =>
  withDir("wa-reaction-", async (dir) => {
    const f = fixture(dir, {
      FAKE_SCRIPT: JSON.stringify(["[fi o:react 👍]\nDone."]),
    });
    const h = await f.start();
    try {
      assert.equal(await h.say("ok"), "Done.");
    } finally {
      await h.close();
    }
  }));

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
test("WA real scheduler interval, restart, manual management, no Telegram inheritance", (t) =>
  withDir("wac-", async (dir) => {
    // Exercise the real interval callback without a 15-second wall-clock wait.
    t.mock.timers.enable({ apis: ["setInterval"] });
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
      t.mock.timers.tick(SCHEDULE_POLL_MS);
      await h.relay.idle();
      assert.equal(f.texts.length, n + 2);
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
        const sent = f.texts.length;
        const response = await h.say("/crons run 1");
        assert.match(response, /Queued/);
        assert.doesNotMatch(response, /progress|NOTHING/);
        const history = await h.say("/crons history 1");
        assert.match(history, /· silent$/);
        assert.doesNotMatch(history, /progress|NOTHING/);
        assert.equal(f.texts.filter((x) => x.includes("failed.")).length, 0);
        assert.deepEqual(f.texts.slice(sent), [response, history]);
      } finally {
        await h.close();
      }
    }),
  );
test("WA delivers a completed agent report exactly once after a failed tool", () =>
  withDir("wac-", async (dir) => {
    const f = fixture(dir, {
      FAKE_UPDATES: JSON.stringify([
        {
          sessionUpdate: "tool_call",
          toolCallId: "one",
          title: "Check",
          status: "failed",
          rawOutput: "SYNTHETIC_SECRET",
        },
        {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "The public catalog lists an updated edition.",
          },
        },
      ]),
    });
    const h = await f.start();
    try {
      await h.say("/crons agent once 5 inspect");
      await h.say("/crons run 1");
      await h.relay.tick();
      assert.match(await h.say("/crons history 1"), /succeeded · sent/);
      assert.equal(
        f.texts.filter(
          (text) => text === "The public catalog lists an updated edition.",
        ).length,
        1,
      );
      assert.doesNotMatch(f.texts.join("\n"), /SYNTHETIC_SECRET/);
      assert.equal(await h.say("/crons history 1", other), "");
      assert.ok(f.to.every((id) => id === owner));
    } finally {
      await h.close();
    }
  }));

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
      // The MCP subprocess uses wall time, whereas the relay uses the fixture
      // clock. Advance to the persisted deadline instead of assuming the
      // subprocess finished within one second of the fixture clock.
      const task = h.store.get<{ next_run: number }>(
        "SELECT next_run FROM schedules WHERE text=?",
        "task",
      );
      assert.ok(task);
      f.advanceTo(task.next_run);
      await h.relay.tick();
      await h.relay.idle();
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

import { telegramMenuCommands } from "../src/relay/commands.js";
test("WA keeps textual help and does not handle Telegram's /menu", () =>
  withDir("wac-", async (dir) => {
    const f = fixture(dir);
    const h = await f.start();
    try {
      const help = await h.say("/start");
      assert.equal(await h.say("/help"), help);
      assert.doesNotMatch(help, /\/menu\b/);
      for (const { command } of telegramMenuCommands("complete", true))
        if (command !== "menu")
          assert.ok(help.includes("/" + command), command);
      assert.match(await h.say("/telemetry"), /usage|turn|token/i);
      assert.match(await h.say("/stop"), /Nothing to stop/);
      assert.match(await h.say("/memory status"), /Automatic/);
      assert.equal(prompts(dir).length, 0);
      assert.equal(await h.say("/menu"), "reply 1 to: /menu");
      assert.equal(prompts(dir).length, 1);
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
      assert.match(
        await h.say("/model deep"),
        /Model set to deep[\s\S]*\/thinking high/,
      );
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
    const f = fixture(dir, {
      FAKE_SCRIPT: JSON.stringify(["Review", { tool: "one" }]),
      FAKE_WAIT_PERMISSION: "1",
    });
    f.config.allowedUsers.push(owner);
    const h = await f.start();
    try {
      const help = await h.say("/help");
      assert.doesNotMatch(help, /Telegram/);
      assert.match(help, /harness confirm/);
      assert.match(help, /approve <code>/);
      await h.poll("PERMISSION");
      await waitFor(() => f.texts.some((x) => /\/approve [a-f0-9]+ /.test(x)));
      assert.equal(f.texts.at(-2), "Review");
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

test("official WA sends a complete formatted block while the tool is blocked", () =>
  withDir("wa-live-", async (dir) => {
    const gate = join(dir, "resume");
    const f = fixture(dir, {
      FAKE_SCRIPT: JSON.stringify([
        "**In",
        { thought: "secret" },
        "spect**",
        " now",
        { tool: "private title" },
        { waitFor: gate },
        "Done.",
      ]),
    });
    const h = await f.start();
    try {
      await h.poll("go");
      await waitFor(() => existsSync(gate + ".blocked"));
      await waitFor(() => f.payloads.length > 0, 1500);
      assert.deepEqual(f.texts, ["*Inspect* now"]);
      assert.equal(f.payloads[0].to, owner);
      assert.equal(f.payloads[0].context, undefined);
      writeFileSync(gate, "");
      await h.relay.idle();
      assert.deepEqual(f.texts, ["*Inspect* now", "Done."]);
    } finally {
      await h.close();
    }
  }));

for (const wait of ["budget", "multipart", 429, 503] as const)
  test("official WA /stop prevents progress after waiting for " + wait, () =>
    withDir("wa-stop-wait-", async (dir) => {
      const first = "x".repeat(4096);
      const progress = wait === "multipart" ? first + "tail" : "First";
      const f = fixture(dir, {
        FAKE_SCRIPT: JSON.stringify([progress, { tool: "one" }, "Done"]),
      });
      const h = await f.start();
      try {
        if (typeof wait === "number") f.failures.push(wait);
        else {
          // Leave one send slot for the first part, or none for a single part.
          const used = wait === "multipart" ? 11 : 12;
          for (let i = 0; i < used; i++) await h.say("/start");
        }
        const n = f.texts.length;
        f.hooks.beforeSleep = async () => {
          f.hooks.beforeSleep = undefined;
          await h.poll("/stop");
        };
        await h.say("go");
        await h.relay.flush();
        const sent =
          wait === "budget" ? [] : [wait === "multipart" ? first : "First"];
        assert.deepEqual(f.texts.slice(n), [...sent, "Stopped."]);
        assert.equal(
          h.store.get<{ state: string }>(
            "SELECT state FROM outbox WHERE text=?",
            progress,
          )?.state,
          wait === "multipart" ? "uncertain" : "failed",
        );
        assert.ok(f.payloads.every((p) => p.context === undefined));
      } finally {
        await h.close();
      }
    }),
  );

for (const [used, preview] of [
  [11, false],
  [12, false],
  [12, true],
] as const)
  test(`official WA restarts with a pending final after shutdown during pacing (${used} slots used, preview: ${preview})`, () =>
    withDir("wa-final-restart-", async (dir) => {
      const f = fixture(dir, {
        FAKE_SCRIPT: JSON.stringify([
          preview ? "" : "First",
          { tool: "one" },
          "Done",
        ]),
      });
      f.bot.progressMessages = preview;
      const h = await f.start();
      let resume: (() => void) | undefined;
      try {
        for (let i = 0; i < used; i++) await h.say("/start");
        f.hooks.beforeSleep = () =>
          new Promise<void>((resolve) => {
            resume = resolve;
          });
        await h.poll("go");
        await waitFor(() => !!resume);
        if (used === 12)
          await waitFor(() =>
            [...h.relay["chats"].values()].some((chat) => chat.turn?.finished),
          );
      } finally {
        const closing = h.close();
        resume?.();
        await closing;
      }
      const delivered = used === 11 ? ["First"] : [];
      assert.deepEqual(f.texts.slice(used), delivered);
      const restarted = await f.start();
      try {
        assert.deepEqual(f.texts.slice(used), [...delivered, "Done"]);
        assert.equal(f.payloads.at(-1)?.context, undefined);
      } finally {
        await restarted.close();
      }
    }));

test("official WA shutdown never persists an unfinished final", () =>
  withDir("wa-unfinished-", async (dir) => {
    const gate = join(dir, "resume");
    const f = fixture(dir, {
      FAKE_SCRIPT: JSON.stringify([
        "First",
        { tool: "one" },
        "Partial",
        { waitFor: gate },
        " end",
      ]),
    });
    const h = await f.start();
    const channel = h.relay["channel"];
    const stop = channel.stop.bind(channel);
    await h.poll("go");
    await waitFor(
      () => existsSync(gate + ".blocked") && f.texts.includes("First"),
    );
    channel.stop = async () => {
      writeFileSync(gate, "");
      await waitFor(() => [...h.relay["chats"].values()].every((c) => !c.turn));
      await stop();
    };
    await h.close();
    const restarted = await f.start();
    try {
      assert.deepEqual(f.texts, ["First"]);
    } finally {
      await restarted.close();
    }
  }));

test("official WA uncertain progress is reported without replay, even with retry enabled", () =>
  withDir("wa-live-error-", async (dir) => {
    const f = fixture(dir, {
      FAKE_SCRIPT: JSON.stringify(["First", { tool: "one" }, "Last"]),
    });
    f.config.retryAmbiguousSends = true;
    const h = await f.start();
    try {
      f.failures.push(500);
      await h.say("go");
      await h.relay.flush();
      assert.equal(f.texts.filter((t) => t.includes("First")).length, 1);
      assert.match(f.texts[1], /delivery|deliver/i);
      assert.equal(f.texts.at(-1), "Last");
      assert.equal(
        h.store.get<{ state: string }>(
          "SELECT state FROM outbox WHERE text='First'",
        )?.state,
        "uncertain",
      );
    } finally {
      await h.close();
    }
  }));

test("official WA plain tool preview sends only the title once on ambiguous failure", () =>
  withDir("wa-preview-", async (dir) => {
    const f = fixture(dir, {
      FAKE_UPDATES: JSON.stringify([
        {
          sessionUpdate: "tool_call",
          toolCallId: "private-id",
          title: "**Read**",
          rawInput: { arg: "private-input" },
          rawOutput: { value: "private-output" },
          content: [
            {
              type: "content",
              content: { type: "text", text: "private-content" },
            },
          ],
        },
        {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Done" },
        },
      ]),
    });
    f.bot.progressMessages = true;
    f.config.retryAmbiguousSends = true;
    const h = await f.start();
    try {
      f.failures.push(500);
      await h.say("go");
      await h.relay.flush();
      assert.equal(f.texts[0], "… **Read**");
      assert.match(f.texts[1]!, /deliver/i);
      assert.deepEqual(f.texts.slice(2), ["Done"]);
      assert.doesNotMatch(JSON.stringify(f.payloads), /private-/);
      assert.ok(f.payloads.every((p) => p.context === undefined));
    } finally {
      await h.close();
    }
  }));
