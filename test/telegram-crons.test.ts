// Adapted from pi-bot test/telegram-crons.test.ts (4a5ddab).
// Copyright (c) 2026 ForgeZ, MIT. See ../LICENSE.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { TelegramChannel } from "../src/channels/telegram.js";
import type { InlineKeyboard } from "../src/channels/channel.js";
import { Relay } from "../src/relay.js";
import {
  claimAgentRun,
  createSchedule,
  finishAgentRun,
  runScheduleNow,
  updateSchedule,
} from "../src/schedule/schedules.js";
import { Store } from "../src/store.js";
import { fakeBot, harness, readAgentLog, T0, withDir } from "./helpers.js";

const owner = { id: 42, is_bot: false, first_name: "Ana" };
const bot = { id: 123, is_bot: true, first_name: "Fio" };
const chat = { id: 42, type: "private" };

scenario(
  "Smart Cron details show the source run and require a fresh removal confirmation",
  async (f) => {
    const scope = { bot: "test", chat_id: "42", timezone: "UTC" };
    const task = createSchedule(
      f.store,
      scope,
      "Briefing",
      { cron: "0 9 * * *" },
      T0,
      {},
    );
    runScheduleNow(f.store, scope, task.id, T0);
    const run = claimAgentRun(f.store, scope.bot, T0)!;
    finishAgentRun(f.store, scope.bot, run, T0, { result: "Dry" });
    f.store.run(
      "UPDATE outbox SET state='sent',result='1234' WHERE agent_run_id=?",
      run.id,
    );
    const correction = (text: string) =>
      f.message(text, {
        reply_to_message: { message_id: 1234, from: bot, chat, text: "Dry" },
      });
    const open = async () => {
      await f.poll(f.message("/crons"));
      await f.poll(f.callback(f.token(/Briefing/)));
    };
    await f.poll(correction("Correction: report rainfall first."));
    await f.poll(
      f.message(`/crons remove-correction ${task.id}`, {
        chat: { id: 100, type: "private" },
        from: { id: 100, is_bot: false },
      }),
    );
    assert.match(f.texts.at(-1)!, /No current correction/);
    await open();
    assert.match(
      f.view().text,
      new RegExp(`Active correction · run #${run.id} ·`),
    );
    assert.match(f.view().text, /report rainfall first/);
    await f.poll(f.callback(f.token(/Remove correction/)));
    const stale = f.token(/Confirm removal/);
    await f.poll(correction("Correction: show visibility first."));
    await f.poll(f.callback(stale));
    assert.match(f.texts.at(-1)!, /Menu expired or changed/);
    await open();
    assert.match(f.view().text, /show visibility first/);
    await f.poll(f.callback(f.token(/Remove correction/)));
    await f.poll(f.callback(f.token(/Confirm removal/)));
    assert.match(f.view().text, /Correction removed\./);
    assert.match(f.view().text, /No current correction\./);
    assert.ok(f.store.get("SELECT 1 FROM agent_runs WHERE id=?", run.id));
  },
);

type View = {
  text: string;
  message_id: number;
  reply_markup: { inline_keyboard: InlineKeyboard };
};
function scenario(
  name: string,
  run: (f: ReturnType<typeof fixture>) => Promise<void>,
) {
  test(name, () =>
    withDir("fio-cron-menu-", async (dir) => {
      const f = fixture(dir);
      try {
        await f.start();
        await run(f);
        assert.deepEqual(readAgentLog(dir), []);
        assert.equal(f.store.get("SELECT 1 FROM turns"), undefined);
        assert.equal(f.store.get("SELECT 1 FROM sessions"), undefined);
      } finally {
        await f.close();
      }
    }),
  );
}

function fixture(dir: string, agentEnv: Record<string, string> = {}) {
  let store: Store, relay: Relay, channel: TelegramChannel;
  const views: View[] = [],
    payloads: { text: string; entities?: unknown }[] = [],
    texts: string[] = [],
    answers: string[] = [];
  let nextId = 1,
    nextMessage = 500,
    updates: unknown[] = [];
  let hold: { visible: () => void; wait: Promise<void> } | undefined;
  let loseResponse = false;
  let deliveryFailure: "failed" | "uncertain" | undefined;
  let editFails = false,
    offline = false;
  const clock = { now: T0 };
  const fetchImpl: typeof fetch = async (input, init) => {
    const method = String(input).split("/").at(-1);
    const body = JSON.parse(String(init?.body));
    const ok = (result: unknown) => Response.json({ ok: true, result });
    switch (method) {
      case "getUpdates":
        return ok(updates.splice(0));
      case "setMyCommands":
        return ok(true);
      case "answerCallbackQuery":
        answers.push(body.callback_query_id);
        return ok(true);
      case "editMessageText":
      case "sendMessage": {
        if (method === "editMessageText" && editFails)
          return Response.json(
            { ok: false, description: "cannot edit" },
            { status: 400 },
          );
        const message_id = body.message_id ?? nextMessage++;
        if (body.reply_markup) views.push({ ...body, message_id });
        else {
          if (offline)
            throw Object.assign(new Error("offline"), {
              cause: { code: "ENOTFOUND" },
            });
          if (deliveryFailure === "failed")
            return Response.json(
              { ok: false, description: "blocked" },
              { status: 403 },
            );
          payloads.push(body);
          texts.push(body.text);
          if (deliveryFailure === "uncertain")
            throw new Error("response lost after send");
        }
        if (hold && body.reply_markup) {
          const pending = hold;
          hold = undefined;
          pending.visible();
          await pending.wait;
        }
        if (loseResponse && body.reply_markup) {
          loseResponse = false;
          throw new Error("response lost after send");
        }
        return ok({ message_id, chat, from: bot, date: 1 });
      }
      default:
        throw Error("unexpected method " + method);
    }
  };
  async function start(
    botId = bot.id,
    name = "test",
    allowedUserIds = [42, 100],
  ) {
    store = new Store(join(dir, "menu.sqlite"));
    channel = new TelegramChannel({
      botName: name,
      token: [botId, "synthetic"].join(":"),
      allowedUserIds,
      store,
      autoPoll: false,
      fetchImpl,
      log: { info() {}, warn() {}, error() {} },
    });
    relay = new Relay({
      bot: fakeBot(
        dir,
        {
          name,
          timezone: "America/Sao_Paulo",
          channel: { type: "telegram", allowedUserIds, tokenEnv: "TEST" },
        },
        agentEnv,
      ),
      store,
      channel,
      now: () => clock.now,
      env: {},
    });
    await relay.start();
    await relay.idle();
  }
  async function close() {
    await relay.stop();
    store.close();
  }
  async function poll(...items: unknown[]) {
    updates.push(...items);
    assert.equal(await channel.pollOnce(), 0);
    await relay.idle();
  }
  function message(text: string, extra = {}) {
    const id = nextId++;
    return {
      update_id: id,
      message: { message_id: id, date: 1, chat, from: owner, text, ...extra },
    };
  }
  const view = () => views.at(-1)!;
  function token(pattern: RegExp) {
    const button = view()
      ?.reply_markup.inline_keyboard.flat()
      .find((b) => pattern.test(b.text));
    assert.ok(button, `Missing ${pattern}: ${JSON.stringify(view() ?? texts)}`);
    assert.ok(Buffer.byteLength(button.callback_data) <= 64);
    return button.callback_data;
  }
  function callback(data: string, extra = {}, from = owner) {
    const id = nextId++;
    return {
      update_id: id,
      callback_query: {
        id: String(id),
        from,
        data,
        message: {
          message_id: view().message_id,
          date: 1,
          from: bot,
          chat,
          text: view().text,
          ...extra,
        },
      },
    };
  }
  return {
    start,
    close,
    async restart(...args: Parameters<typeof start>) {
      await close();
      await start(...args);
    },
    views,
    view,
    token,
    payloads,
    texts,
    answers,
    failDelivery(value: typeof deliveryFailure) {
      deliveryFailure = value;
    },
    clock,
    poll,
    message,
    callback,
    get store() {
      return store;
    },
    get relay() {
      return relay;
    },
    delayNextResponse() {
      let notify!: () => void, release!: () => void;
      const visible = new Promise<void>((resolve) => {
        notify = resolve;
      });
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      hold = { visible: notify, wait };
      return { visible, release };
    },
    loseNextResponse() {
      loseResponse = true;
    },
    failEdits() {
      editFails = true;
    },
    setOffline(value: boolean) {
      offline = value;
    },
    send: (text: string, extra = {}) => poll(message(text, extra)),
    reply: (text: string, id = view().message_id, from = bot) =>
      poll(
        message(text, {
          reply_to_message: { message_id: id, date: 1, from, chat },
        }),
      ),
    click: (data: string) => poll(callback(data)),
    async choose(...labels: RegExp[]) {
      for (const label of labels) await poll(callback(token(label)));
    },
    rows: () =>
      store.all<{
        id: number;
        text: string;
        cron: string | null;
        next_run: number;
        timezone: string | null;
        paused: number;
      }>("SELECT * FROM schedules WHERE bot='test' AND chat_id='42'"),
    runs: () =>
      store.all<{ state: string; text: string }>(
        "SELECT * FROM outbox WHERE schedule_id>0",
      ),
  };
}

scenario(
  "guided creation and edits require review, preserve literal text and use the bot clock",
  async (f) => {
    await f.send("/crons@test");
    assert.match(f.view()?.text ?? "", /No reminders/);
    assert.match(f.view().text, /America\/Sao_Paulo/);
    await f.choose(/Create/, /One time/, /10 min/);
    const prompt = f.view().message_id;
    assert.match(f.view().text, /reply/i);
    await f.restart();
    await f.reply("/stop");
    assert.match(f.view().text, /\/stop/);
    assert.equal(f.rows().length, 0);
    const confirm = f.token(/Confirm create/);
    await f.poll(f.callback(confirm), f.callback(confirm));
    assert.equal(f.rows().length, 1);
    assert.equal(f.rows()[0].text, "/stop");
    assert.equal(f.rows()[0].next_run, T0 + 600000);
    await f.choose(/Edit text/);
    assert.notEqual(f.view().message_id, prompt);
    await f.reply("stale", prompt);
    await f.reply("wrong bot", undefined, { ...bot, id: 456 });
    await f.reply("x".repeat(1001));
    assert.equal(f.rows()[0].text, "/stop");
    await f.reply("Buy milk\n& bread");
    assert.equal(f.rows()[0].text, "/stop");
    await f.choose(/Confirm change/);
    assert.equal(f.rows()[0].text, "Buy milk\n& bread");
    await f.choose(/Edit time/, /Weekly/, /Monday/, /^09$/, /30–39/, /^35$/);
    assert.equal(f.rows()[0].cron, null);
    assert.match(f.view().text, /Monday.*09:35/);
    await f.choose(/Confirm change/);
    const row = f.rows()[0];
    assert.equal(row.cron, "35 9 * * 1");
    assert.equal(row.timezone, "America/Sao_Paulo");
    assert.equal(row.next_run, Date.parse("2026-12-14T12:35Z"));
    assert.match(f.view().text, /09:35/);
    await f.choose(/Pause/);
    assert.equal(f.rows()[0].paused, 1);
    await f.restart();
    await f.choose(/Resume/);
    assert.equal(f.rows()[0].paused, 0);
    await f.choose(/Back/, /Buy milk/, /Delete/);
    assert.equal(f.rows().length, 1);
    const remove = f.token(/Confirm delete/);
    await f.choose(/Back/);
    await f.click(remove);
    assert.equal(f.rows().length, 1);
    await f.choose(/Delete/, /Confirm delete/);
    assert.deepEqual(f.rows(), []);
    assert.deepEqual(f.runs(), []);
    await f.choose(/Close/);
    assert.deepEqual(f.view().reply_markup.inline_keyboard, []);
  },
);

scenario(
  "run now needs confirmation, queues once across edit failure, concurrent replay and offline restart",
  async (f) => {
    await f.send("/crons once 10 hello");
    await f.send("/crons");
    await f.choose(/hello/, /Pause/, /Run now/);
    assert.deepEqual(f.runs(), []);
    const cancelled = f.token(/Confirm run/);
    await f.choose(/Back/);
    await f.click(cancelled);
    assert.deepEqual(f.runs(), []);
    await f.choose(/Run now/);
    const before = f.rows();
    const confirm = f.token(/Confirm run/);
    const click = f.callback(confirm);
    f.setOffline(true);
    f.failEdits();
    await Promise.all([f.poll(click), f.poll(f.callback(confirm))]);
    assert.match(f.view().text, /queued/i);
    assert.doesNotMatch(f.view().text, /delivered/i);
    assert.notEqual(
      f.view().message_id,
      click.callback_query.message.message_id,
    );
    assert.deepEqual(
      f.runs().map((r) => r.state),
      ["pending"],
    );
    await f.choose(/History/);
    assert.match(f.view().text, /queued/i);
    f.setOffline(false);
    await f.restart();
    await f.poll(click);
    await f.choose(/Back/, /History/);
    assert.match(f.view().text, /delivered/i);
    assert.deepEqual(
      f.texts.filter((t) => t === "hello"),
      ["hello"],
    );
    assert.deepEqual(
      f.runs().map((r) => r.state),
      ["sent"],
    );
    assert.deepEqual(f.rows(), before);
    await f.choose(/Back/, /Delete/, /Confirm delete/);
    assert.equal(f.runs().length, 1);
  },
);

scenario(
  "buttons are scoped to private owner, bot, message, current row and expiry",
  async (f) => {
    await f.send("/crons once 10 private");
    await f.send("/crons once 10 foreign", {
      chat: { ...chat, id: 100 },
      from: { ...owner, id: 100 },
    });
    await f.send("/crons", { chat: { id: -10, type: "supergroup" } });
    assert.equal(f.views.length, 0);
    await f.send("/crons");
    assert.doesNotMatch(JSON.stringify(f.view()), /foreign/);
    await f.choose(/private/);
    const pause = f.token(/Pause/);
    const count = f.views.length;
    await f.poll(
      f.callback(pause, { message_id: 1234 }),
      f.callback(pause, { from: { ...bot, id: 456 } }),
      f.callback(pause, { chat: { ...chat, id: 100 } }, { ...owner, id: 100 }),
      f.callback(pause, { chat: { id: -10, type: "group" } }),
      f.callback(pause, {}, { ...owner, id: 101 }),
      f.callback(pause, { date: 0 }),
      f.callback(pause, { message_thread_id: 2 }),
      f.callback(pause + "x"),
    );
    assert.equal(f.views.length, count);
    assert.equal(f.rows()[0].paused, 0);
    assert.equal(f.answers.length, 9);
    await f.restart(456);
    await f.poll(f.callback(pause, { from: { ...bot, id: 456 } }));
    await f.restart(123, "other");
    await f.click(pause);
    await f.restart(123, "test", [100]);
    await f.click(pause);
    assert.equal(f.rows()[0].paused, 0);
    await f.restart();
    await f.send("/crons");
    await f.choose(/private/);
    const stale = f.token(/Pause/);
    f.store.run("UPDATE schedules SET text='changed' WHERE chat_id='42'");
    await f.click(stale);
    assert.equal(f.rows()[0].paused, 0);
    await f.send("/crons");
    await f.choose(/changed/);
    f.clock.now += 16 * 60000;
    await f.choose(/Pause/);
    assert.equal(f.rows()[0].paused, 0);
    assert.deepEqual(f.runs(), []);
  },
);

scenario(
  "reopening invalidates old prompts, and navigation and pagination never trigger a turn",
  async (f) => {
    for (let i = 0; i < 9; i++) await f.send("/crons once 30 note" + i);
    await f.send("/crons");
    await f.choose(
      /Next/,
      /note8/,
      /Back/,
      /Previous/,
      /Create/,
      /Daily/,
      /Back/,
      /One time/,
      /5 min/,
    );
    const old = f.view().message_id;
    await f.reply("/crons");
    await f.reply("/crons cancel 1", old);
    assert.equal(f.rows().length, 9);
    await f.choose(/Create/, /One time/, /5 min/, /Back/);
    await f.reply("not a prompt", old);
    assert.equal(f.rows().length, 9);
    await f.send("/help");
    assert.match(f.texts.at(-1)!, /\/crons/);
    assert.deepEqual(f.runs(), []);
  },
);

scenario(
  "a visible prompt without a send receipt cannot route replies into commands or ACP after restart",
  async (f) => {
    await f.send("/crons once 10 original");
    await f.send("/crons");
    await f.choose(/original/);
    f.loseNextResponse();
    await f.choose(/Edit text/);
    const reply_to_message = { ...f.view(), chat, from: bot, date: 1 };
    await f.restart();
    await f.send("/crons cancel 1", { reply_to_message });
    assert.equal(f.rows().length, 1);
    await f.send("must stay local", { reply_to_message });
    assert.equal(f.store.get("SELECT 1 FROM turns"), undefined);
    assert.equal(f.rows()[0].text, "original");
    assert.match(f.texts.at(-1)!, /expired/i);
  },
);

scenario(
  "a rejected manual confirmation stays spent after a queued delivery completes",
  async (f) => {
    await f.send("/crons once 10 hello");
    await f.send("/crons");
    await f.choose(/hello/, /Run now/);
    const update = f.callback(f.token(/Confirm run/));
    f.setOffline(true);
    f.store.enqueue("test", "42", "earlier", undefined, T0, 1);
    await f.poll(update);
    assert.equal(f.runs().length, 1);
    f.setOffline(false);
    await f.restart();
    assert.equal(f.runs()[0].state, "sent");
    await f.poll(update);
    assert.equal(f.runs().length, 1);
  },
);

scenario(
  "revoking a chat and later allowing it again invalidates its old keyboard",
  async (f) => {
    await f.send("/crons once 10 hello");
    await f.send("/crons");
    await f.choose(/hello/);
    const update = f.callback(f.token(/Pause/));
    await f.restart(123, "test", [100]);
    await f.restart();
    await f.poll(update);
    assert.equal(f.rows()[0].paused, 0);
  },
);

scenario(
  "a late receipt cannot replace a newer menu or activate an unbound button",
  async (f) => {
    await f.send("/crons once 10 hello");
    const pending = f.delayNextResponse();
    const first = f.send("/crons");
    await pending.visible;
    const old = f.callback(f.token(/hello/));
    try {
      await f.poll(old);
      assert.equal(f.views.length, 1);
      await f.send("/crons");
    } finally {
      pending.release();
      await first;
    }
    await f.poll(old);
    assert.equal(f.views.length, 2);
    await f.choose(/hello/, /Pause/);
    assert.equal(f.rows()[0].paused, 1);
  },
);

scenario(
  "history distinguishes uncertain and failed sends without leaking transport errors or another chat",
  async (f) => {
    await f.send("/crons cron UTC 0 9 * * * | hello");
    await f.send("/crons");
    await f.choose(/hello/);
    assert.match(f.view().text, /09:00 · UTC/);
    assert.match(f.view().text, /06:00 · America\/Sao_Paulo/);
    for (const [state, id] of [
      ["failed", "42"],
      ["uncertain", "42"],
      ["sent", "100"],
    ]) {
      const row = f.store.enqueue("test", id, "other", undefined, T0, 1);
      f.store.run(
        "UPDATE outbox SET state=?,result='internal diagnostic' WHERE id=?",
        state,
        row,
      );
    }
    await f.choose(/History/);
    assert.match(f.view().text, /uncertain/i);
    assert.match(f.view().text, /failed/i);
    assert.doesNotMatch(f.view().text, /delivered|diagnostic|other/i);
    await f.choose(/Back/, /Edit text/);
    await f.reply("updated");
    await f.choose(/Confirm change/);
    assert.equal(f.rows()[0].timezone, "UTC");
  },
);

const labels = (view: View) =>
  view.reply_markup.inline_keyboard.map((row) => row.map((b) => b.text));

const saoPauloScope = {
  bot: "test",
  chat_id: "42",
  timezone: "America/Sao_Paulo",
};

scenario(
  "mobile list renders compact header and buttons for 6 tasks in America/Sao_Paulo without leaking prompt or executing",
  async (f) => {
    const tasks: Array<[string, string, boolean]> = [
      [
        "Atena - cotações de metais raros. Crie um relatório confidencial…",
        "0 8 * * *",
        true,
      ],
      ["Atena - auditoria dos rascunhos do dia.", "30 9 * * *", true],
      ["Atena - newsletter diária", "0 12 * * *", true],
      ["Atena - notícias diárias", "15 14 * * *", true],
      ["lembrete de publicação", "0 16 * * *", false],
      ["resumo semanal", "0 9 * * 1", false],
    ];
    for (const [text, cron, agent] of tasks)
      createSchedule(
        f.store,
        saoPauloScope,
        text,
        { cron },
        f.clock.now,
        agent ? {} : undefined,
      );

    await f.send("/crons");
    const listView = f.view();
    assert.equal(listView.text, "Crons (6) · America/Sao_Paulo");
    assert.deepEqual(labels(listView), [
      ["Dec 13 08:00 · cotações de metais raros"],
      ["Dec 13 09:30 · auditoria dos rascunhos do dia"],
      ["Dec 13 12:00 · newsletter diária"],
      ["Dec 13 14:15 · notícias diárias"],
      ["Dec 13 16:00 · lembrete de publicação"],
      ["Dec 14 09:00 · resumo semanal"],
      ["Create reminder", "Create agent task"],
      ["Daily agent window", "Watch deliveries"],
      ["Recent runs", "Close"],
    ]);

    await f.click(listView.reply_markup.inline_keyboard[0]![0]!.callback_data);
    assert.equal(
      f.view().text,
      [
        "Agent task #1 · Active",
        "Daily at 08:00 · America/Sao_Paulo",
        "Next: 2026-12-13 08:00 · America/Sao_Paulo",
        "Model: bot default · Effort: bot default",
        "No current correction.",
        "",
        "Atena - cotações de metais raros. Crie um relatório confidencial…",
      ].join("\n"),
    );
    assert.deepEqual(labels(f.view()), [
      ["Pause", "Preview", "Run now"],
      ["Edit time", "Edit prompt"],
      ["History", "Delete…"],
      ["Edit model", "Edit effort"],
      ["← Back"],
    ]);
    assert.deepEqual(f.runs(), []);
    assert.deepEqual(f.store.all("SELECT * FROM agent_runs"), []);

    await f.choose(/← Back/);
    assert.equal(f.view().text, "Crons (6) · America/Sao_Paulo");
    assert.deepEqual(labels(f.view()), labels(listView));
  },
);

scenario(
  "mobile list preserves unique name prefixes and strips repeated prefixes dynamically per chat",
  async (f) => {
    createSchedule(
      f.store,
      saoPauloScope,
      "Atlas - cotações de metais. Não mostrar isto.",
      { cron: "0 8 * * *" },
      f.clock.now,
      {},
    );
    createSchedule(
      f.store,
      saoPauloScope,
      "Boreal - auditoria diária.",
      { cron: "0 9 * * *" },
      f.clock.now,
    );
    createSchedule(
      f.store,
      saoPauloScope,
      "Ceres: resumo semanal",
      { cron: "0 10 * * *" },
      f.clock.now,
      {},
    );
    createSchedule(
      f.store,
      { ...saoPauloScope, chat_id: "100" },
      "Boreal - tarefa externa",
      { cron: "0 10 * * *" },
      f.clock.now,
      {},
    );

    await f.send("/crons");
    assert.equal(f.view().text, "Crons (3) · America/Sao_Paulo");
    assert.deepEqual(labels(f.view()), [
      ["Dec 13 08:00 · Atlas - cotações de metais"],
      ["Dec 13 09:00 · Boreal - auditoria diária"],
      ["Dec 13 10:00 · Ceres: resumo semanal"],
      ["Create reminder", "Create agent task"],
      ["Daily agent window", "Watch deliveries"],
      ["Recent runs", "Close"],
    ]);

    createSchedule(
      f.store,
      saoPauloScope,
      "Atlas - relatório noturno",
      { cron: "0 11 * * *" },
      f.clock.now,
      {},
    );
    await f.send("/crons");
    assert.equal(f.view().text, "Crons (4) · America/Sao_Paulo");
    assert.deepEqual(labels(f.view()), [
      ["Dec 13 08:00 · cotações de metais"],
      ["Dec 13 09:00 · Boreal - auditoria diária"],
      ["Dec 13 10:00 · Ceres: resumo semanal"],
      ["Dec 13 11:00 · relatório noturno"],
      ["Create reminder", "Create agent task"],
      ["Daily agent window", "Watch deliveries"],
      ["Recent runs", "Close"],
    ]);

    createSchedule(
      f.store,
      saoPauloScope,
      "Atlas - resumo diário",
      { cron: "0 12 * * *" },
      f.clock.now,
      {},
    );
    createSchedule(
      f.store,
      saoPauloScope,
      "Boreal - resumo diário",
      { cron: "0 12 * * *" },
      f.clock.now,
      {},
    );
    await f.send("/crons");
    assert.equal(f.view().text, "Crons (6) · America/Sao_Paulo");
    assert.deepEqual(labels(f.view()), [
      ["Dec 13 08:00 · Atlas - cotações de metais"],
      ["Dec 13 09:00 · Boreal - auditoria diária"],
      ["Dec 13 10:00 · Ceres: resumo semanal"],
      ["Dec 13 11:00 · Atlas - relatório noturno"],
      ["Dec 13 12:00 · Atlas - resumo diário"],
      ["Dec 13 12:00 · Boreal - resumo diário"],
      ["Create reminder", "Create agent task"],
      ["Daily agent window", "Watch deliveries"],
      ["Recent runs", "Close"],
    ]);
  },
);

scenario(
  "mobile list disambiguates duplicate visible labels with ordinals and shows date/time on paused tasks",
  async (f) => {
    const first = createSchedule(
      f.store,
      saoPauloScope,
      "Orion - checagem diária. Detalhe A.",
      { cron: "0 8 * * *" },
      f.clock.now,
      {},
    );
    const second = createSchedule(
      f.store,
      saoPauloScope,
      "Orion - checagem diária. Detalhe B.",
      { cron: "0 8 * * *" },
      f.clock.now,
      {},
    );
    createSchedule(
      f.store,
      saoPauloScope,
      "Orion - checagem diária. Detalhe C.",
      { cron: "0 15 * * *" },
      f.clock.now,
    );
    const pausedAgent = createSchedule(
      f.store,
      saoPauloScope,
      "Orion - resumo semanal",
      { cron: "0 16 * * *" },
      f.clock.now,
      {},
    );
    const pausedReminder = createSchedule(
      f.store,
      saoPauloScope,
      "Orion - resumo semanal",
      { cron: "0 16 * * *" },
      f.clock.now,
    );
    const pausedUnique = createSchedule(
      f.store,
      saoPauloScope,
      "Orion - auditoria mensal",
      { cron: "0 17 * * *" },
      f.clock.now,
    );
    for (const item of [pausedAgent, pausedReminder, pausedUnique])
      updateSchedule(
        f.store,
        saoPauloScope,
        item.id,
        { paused: true },
        f.clock.now,
      );

    await f.send("/crons");
    const listView = f.view();
    assert.equal(listView.text, "Crons (6) · America/Sao_Paulo");
    assert.deepEqual(labels(listView), [
      ["Dec 13 08:00 · checagem diária (1)"],
      ["Dec 13 08:00 · checagem diária (2)"],
      ["Dec 13 15:00 · checagem diária"],
      ["⏸ Dec 13 16:00 · resumo semanal (1)"],
      ["⏸ Dec 13 16:00 · resumo semanal (2)"],
      ["⏸ Dec 13 17:00 · auditoria mensal"],
      ["Create reminder", "Create agent task"],
      ["Daily agent window", "Watch deliveries"],
      ["Recent runs", "Close"],
    ]);

    await f.choose(/^Dec 13 08:00 · checagem diária \(1\)$/);
    assert.match(f.view().text, new RegExp(`Agent task #${first.id} · Active`));
    assert.match(f.view().text, /Detalhe A\./);
    await f.choose(/^← Back$/);

    await f.choose(/^Dec 13 08:00 · checagem diária \(2\)$/);
    assert.match(
      f.view().text,
      new RegExp(`Agent task #${second.id} · Active`),
    );
    assert.match(f.view().text, /Detalhe B\./);
    await f.choose(/^← Back$/);

    await f.choose(/^⏸ Dec 13 16:00 · resumo semanal \(1\)$/);
    assert.match(
      f.view().text,
      new RegExp(`Agent task #${pausedAgent.id} · Paused`),
    );
    assert.ok(f.token(/^Resume$/));
    await f.choose(/^← Back$/);

    await f.choose(/^⏸ Dec 13 16:00 · resumo semanal \(2\)$/);
    assert.match(
      f.view().text,
      new RegExp(`Reminder #${pausedReminder.id} · Paused`),
    );
    assert.ok(f.token(/^Resume$/));
    assert.deepEqual(f.runs(), []);
    assert.deepEqual(f.store.all("SELECT * FROM agent_runs"), []);
  },
);

scenario(
  "mobile list shows page indicator only for multiple pages, paginates, and enforces auth",
  async (f) => {
    for (let i = 1; i <= 9; i++)
      createSchedule(
        f.store,
        saoPauloScope,
        `Nova - item ${i}. Corpo privado ${i}.`,
        { afterMinutes: i * 10 },
        f.clock.now,
        i % 2 === 1 ? {} : undefined,
      );

    await f.send("/crons", {
      chat: { id: 999, type: "private" },
      from: { id: 999, is_bot: false, first_name: "Mallory" },
    });
    await f.send("/crons", { chat: { id: -10, type: "supergroup" } });
    assert.equal(f.views.length, 0);
    assert.equal(
      f.texts.at(-1),
      "Schedules are available only in an authorized private chat.",
    );

    await f.send("/crons");
    const page1 = f.view();
    assert.equal(page1.text, "Crons (9) · 1/2 · America/Sao_Paulo");
    assert.deepEqual(labels(page1), [
      ["Dec 12 17:25 · item 1"],
      ["Dec 12 17:35 · item 2"],
      ["Dec 12 17:45 · item 3"],
      ["Dec 12 17:55 · item 4"],
      ["Dec 12 18:05 · item 5"],
      ["Dec 12 18:15 · item 6"],
      ["Dec 12 18:25 · item 7"],
      ["Dec 12 18:35 · item 8"],
      ["Next →"],
      ["Create reminder", "Create agent task"],
      ["Daily agent window", "Watch deliveries"],
      ["Recent runs", "Close"],
    ]);

    const firstToken = page1.reply_markup.inline_keyboard[0]![0]!.callback_data;
    const viewsBefore = f.views.length;
    await f.poll(
      f.callback(
        firstToken,
        { chat: { ...chat, id: 100 } },
        { ...owner, id: 100 },
      ),
    );
    assert.equal(f.views.length, viewsBefore);

    await f.choose(/^Next →$/);
    assert.equal(f.view().text, "Crons (9) · 2/2 · America/Sao_Paulo");
    assert.deepEqual(labels(f.view()), [
      ["Dec 12 18:45 · item 9"],
      ["← Previous"],
      ["Create reminder", "Create agent task"],
      ["Daily agent window", "Watch deliveries"],
      ["Recent runs", "Close"],
    ]);

    await f.choose(/^Dec 12 18:45 · item 9$/);
    assert.match(f.view().text, /Agent task #9 · Active/);
    assert.match(f.view().text, /Corpo privado 9\./);
    assert.deepEqual(f.runs(), []);
    assert.deepEqual(f.store.all("SELECT * FROM agent_runs"), []);

    await f.choose(/^← Back$/);
    assert.equal(f.view().text, "Crons (9) · 2/2 · America/Sao_Paulo");
    await f.choose(/^← Previous$/);
    assert.equal(f.view().text, "Crons (9) · 1/2 · America/Sao_Paulo");
  },
);

test("/crons preserves plain-text fallback without inline buttons when menu is unavailable", () =>
  withDir("fio-cron-fallback-", async (dir) => {
    const h = await harness(
      dir,
      fakeBot(dir, { timezone: "America/Sao_Paulo" }),
    );
    try {
      await h.channel.push("/crons once 10 lembrete de publicação");
      await h.relay.idle();
      await h.channel.push("/crons");
      await h.relay.idle();
      const reply = h.channel.texts().at(-1)!;
      assert.match(reply, /#1 .*lembrete de publicação/);
      assert.match(reply, /\/crons once 10 <text>/);
      assert.deepEqual(readAgentLog(dir), []);
    } finally {
      await h.close();
    }
  }));

const narration = "Let me see the message tools.";
const chunk = (text: string, messageId?: string) => ({
  sessionUpdate: "agent_message_chunk",
  messageId,
  content: { type: "text", text },
});
const tool = {
  sessionUpdate: "tool_call",
  title: "Synthetic lookup",
  status: "in_progress",
  toolCallId: "t1",
};
const done = {
  sessionUpdate: "tool_call_update",
  toolCallId: "t1",
  status: "completed",
};
const diagnostics: Record<string, string> = {
  denied: "Scheduled tool permission denied.",
  "incomplete tool": "Empty agent response",
  "no final": "Empty agent response",
  "prompt echo": "Agent repeated the task instead of providing a result.",
};
const printUpdates = [
  chunk(narration),
  tool,
  done,
  chunk("NOT"),
  chunk("HING"),
];
for (const [name, updates, expected] of [
  ["print", printUpdates, null],
  ["isolated", [chunk(" NOTHING\n")], null],
  [
    "denied",
    [
      tool,
      { ...done, rawOutput: { permissionDenied: true } },
      chunk("NOTHING"),
    ],
    false,
  ],
  [
    "tool error payload",
    [tool, { ...done, rawOutput: { isError: true } }, chunk("NOTHING")],
    null,
  ],
  [
    "parallel failure",
    [
      tool,
      { ...tool, toolCallId: "t2" },
      { ...done, status: "failed" },
      { ...done, toolCallId: "t2" },
      chunk("NOTHING"),
    ],
    null,
  ],
  [
    "useful failure",
    [tool, { ...done, status: "failed" }, chunk("Could not verify.")],
    "Could not verify.",
  ],
  [
    "two tools",
    [
      chunk(narration),
      tool,
      done,
      chunk("Intermediate"),
      { ...tool, toolCallId: "t2" },
      { ...done, toolCallId: "t2" },
      chunk("Complete."),
    ],
    "Complete.",
  ],
  [
    "final",
    [chunk(narration), tool, done, chunk("Ready "), chunk("today.")],
    "Ready today.",
  ],
  ["message ids", [chunk(narration, "p"), chunk("\n\nNOTHING", "f")], null],
  [
    "legitimate",
    [chunk("Status: NO", "f"), chunk("THING changed.", "f")],
    "Status: NOTHING changed.",
  ],
  [
    "literal paragraph",
    [chunk("The literal value is:\n\nNOTHING")],
    "The literal value is:\n\nNOTHING",
  ],
  [
    "failed tool",
    [chunk(narration), tool, { ...done, status: "failed" }, chunk("NOTHING")],
    null,
  ],
  ["incomplete tool", [chunk(narration), tool, chunk("NOTHING")], false],
  ["no final", [chunk(narration), tool, done], false],
  [
    "credential terminology without a credential",
    [chunk("The bearer token is valid.")],
    "The bearer token is valid.",
  ],
  [
    "prompt echo",
    [chunk(narration), tool, done, chunk("Synthetic task")],
    false,
  ],
] as const)
  test("cron output: " + name, () =>
    withDir("fio-result-", async (dir) => {
      const f = fixture(dir, {
        FAKE_UPDATES: JSON.stringify(updates),
      });
      await f.start();
      try {
        const scope = { bot: "test", chat_id: "42", timezone: "UTC" };
        createSchedule(
          f.store,
          scope,
          "Synthetic task",
          { afterMinutes: 1 },
          T0,
          {},
        );
        f.clock.now += 60000;
        await Promise.all([f.relay.tick(), f.relay.tick()]);
        await f.relay.idle();
        const row = f.store.get<{
          state: string;
          result: string | null;
          error: string | null;
        }>("select state,result,error from agent_runs")!;
        assert.deepEqual(
          f.texts,
          expected === null
            ? []
            : expected === false
              ? ["Agent task #1 failed. Check /crons history."]
              : [expected],
        );
        assert.equal(
          row.state,
          expected === null
            ? "silent"
            : expected === false
              ? "failed"
              : "succeeded",
        );
        assert.equal(row.error, diagnostics[name] ?? null);
        assert.equal(row.result, expected || null);
        assert.equal(
          readAgentLog(dir).filter((l) => l.method === "session/prompt").length,
          1,
        );
        await f.poll(f.message("/crons"));
        await f.poll(f.callback(f.token(/Recent runs/)));
        assert.ok(!f.view().text.includes(narration));
        if (expected) assert.ok(f.view().text.includes(expected));
        if (!expected) assert.doesNotMatch(f.view().text, /NOTHING/);
        if (expected === null) assert.match(f.view().text, /· Silent/);
      } finally {
        await f.close();
      }
    }),
  );

test("cron output: interactive blocks and reminders stay literal", () =>
  withDir("fio-literal-", async (dir) => {
    const f = fixture(dir, { FAKE_UPDATES: JSON.stringify(printUpdates) });
    await f.start();
    try {
      await f.poll(f.message("Interactive"));
      createSchedule(
        f.store,
        { bot: "test", chat_id: "42", timezone: "UTC" },
        "NOTHING",
        { afterMinutes: 1 },
        T0,
      );
      f.clock.now += 60000;
      await f.relay.tick();
      await f.relay.idle();
      assert.deepEqual(f.texts, [narration, "NOTHING", "NOTHING"]);
    } finally {
      await f.close();
    }
  }));

test("scheduled quote: format agent results but not literal reminders", () =>
  withDir("fio-quotes-", async (dir) => {
    const source = "> **Oi**\n>\n> fim";
    const f = fixture(dir, { FAKE_UPDATES: JSON.stringify([chunk(source)]) });
    await f.start();
    try {
      const scope = { bot: "test", chat_id: "42", timezone: "UTC" };
      createSchedule(f.store, scope, source, { afterMinutes: 1 }, T0);
      createSchedule(
        f.store,
        scope,
        "Synthetic task",
        { afterMinutes: 1 },
        T0,
        {},
      );
      f.clock.now += 60000;
      await f.relay.tick();
      await f.relay.idle();
      assert.deepEqual(
        f.payloads.map(({ text, entities }) => [text, entities]),
        [
          [source, undefined],
          [
            "Oi\n\nfim",
            [
              { type: "blockquote", offset: 0, length: 7 },
              { type: "bold", offset: 0, length: 2 },
            ],
          ],
        ],
      );
    } finally {
      await f.close();
    }
  }));

// Produced offline with @agentclientprotocol/claude-agent-acp 0.118.1
// toAcpNotifications + ToolCallFieldTracker, using Fio's v1 capabilities.
const executorCalls = [
  {
    _meta: { claudeCode: { toolName: "mcp__executor__call" } },
    toolCallId: "a",
    sessionUpdate: "tool_call",
    name: "mcp__executor__call",
    rawInput: {},
    status: "pending",
    title: "executor: call",
    kind: "other",
    content: [],
  },
  {
    _meta: { claudeCode: { toolName: "mcp__executor__call" } },
    toolCallId: "a",
    sessionUpdate: "tool_call_update",
    rawInput: { calls: [{ path: "tools.synthetic.lookup", input: { id: 1 } }] },
  },
  {
    _meta: { claudeCode: { toolName: "mcp__executor__call" } },
    toolCallId: "a",
    sessionUpdate: "tool_call_update",
    status: "failed",
    rawOutput: [{ type: "text", text: "Request timed out" }],
    content: [
      {
        type: "content",
        content: { type: "text", text: "```\nRequest timed out\n```" },
      },
    ],
  },
  {
    _meta: { claudeCode: { toolName: "mcp__executor__call" } },
    toolCallId: "b",
    sessionUpdate: "tool_call",
    name: "mcp__executor__call",
    rawInput: {},
    status: "pending",
    title: "executor: call",
    kind: "other",
    content: [],
  },
  {
    _meta: { claudeCode: { toolName: "mcp__executor__call" } },
    toolCallId: "b",
    sessionUpdate: "tool_call_update",
    rawInput: { calls: [{ path: "tools.synthetic.lookup", input: { id: 1 } }] },
  },
  {
    _meta: { claudeCode: { toolName: "mcp__executor__call" } },
    toolCallId: "b",
    sessionUpdate: "tool_call_update",
    status: "completed",
    rawOutput: [{ type: "text", text: "OK" }],
    content: [{ type: "content", content: { type: "text", text: "OK" } }],
  },
];
const useful = "The updated edition contains three new articles.";
const claudeEnv = (updates: object[]) => ({
  FAKE_AGENT_INFO: "@agentclientprotocol/claude-agent-acp@0.118.1",
  FAKE_UPDATES: JSON.stringify(updates),
});
async function failedCron(
  f: ReturnType<typeof fixture>,
  text = "Check the edition",
) {
  createSchedule(
    f.store,
    { bot: "test", chat_id: "42", timezone: "UTC" },
    text,
    { afterMinutes: 1 },
    T0,
    {},
  );
  f.clock.now += 60000;
  await f.relay.tick();
  await f.relay.idle();
  await f.poll(f.message("/crons"));
  await f.poll(f.callback(f.token(/Recent runs/)));
}
test("failed execute tool does not withhold a Portuguese newsletter summary", () =>
  withDir("fio-newsletter-", async (dir) => {
    const newsletter = [
      "✅ A newsletter de hoje foi entregue com sucesso.",
      "Confirmei diretamente no Nightmail.",
      "- Campanha de 16/12/2026",
      "- Conclusão às 17h32",
      "- 4 de 4 entregas confirmadas",
      "- Nenhuma rejeição ou pendência",
      "Não houve reenvio nem duplicidade.",
    ].join("\n");
    const calls = executorCalls.map((call) =>
      call.sessionUpdate === "tool_call" ? { ...call, kind: "execute" } : call,
    );
    const f = fixture(
      dir,
      claudeEnv([
        ...calls.slice(0, 2),
        {
          ...calls[2],
          rawOutput: {
            exitCode: 17,
            message: "Não foi possível conferir 4 de 4 entregas no histórico.",
          },
        },
        ...calls.slice(3, 5),
        {
          ...calls[5],
          rawOutput: {
            date: "16/12/2026",
            time: "17h32",
            count: 4,
            status: "4 de 4 entregas confirmadas",
          },
        },
        chunk(newsletter),
      ]),
    );
    await f.start();
    try {
      await failedCron(f, "Verifique a campanha de hoje.");
      assert.equal(f.texts.length, 1);
      assert.equal(f.texts[0], newsletter);
      assert.deepEqual(
        {
          ...f.store.get<Record<string, string | null>>(
            "SELECT state, result, error FROM agent_runs",
          ),
        },
        {
          state: "succeeded",
          result: newsletter,
          error: null,
        },
      );
    } finally {
      await f.close();
    }
  }));

test("cron replaces a response containing credentials before storage and delivery", () =>
  withDir("fio-cron-credential-", async (dir) => {
    const f = fixture(
      dir,
      claudeEnv([
        ...executorCalls,
        chunk(useful + "\nAuthorization: Bearer synthetic-fixture"),
      ]),
    );
    await f.start();
    try {
      await failedCron(f);
      const result = "Report omitted because it contained credentials.";
      assert.deepEqual(f.texts, [result]);
      assert.deepEqual(
        {
          ...f.store.get<Record<string, string | null>>(
            "SELECT state, result, error FROM agent_runs",
          ),
        },
        { state: "succeeded", result, error: null },
      );
      assert.doesNotMatch(
        JSON.stringify(f.store.all("SELECT text FROM outbox")),
        /synthetic-fixture/,
      );
    } finally {
      await f.close();
    }
  }));

for (const reason of ["restart", "forget", "off"] as const)
  test("legacy unverified report retention: " + reason, () =>
    withDir("fio-expire-", async (dir) => {
      const f = fixture(dir, claudeEnv([...executorCalls, chunk(useful)]));
      await f.start();
      try {
        await failedCron(f);
        f.store.run(
          "UPDATE agent_runs SET state='unverified', error='Scheduled tool: execution failed.'",
        );
        await f.poll(f.message("/crons"));
        await f.poll(f.callback(f.token(/Recent runs/)));
        assert.match(f.view().text, /Completed · unverified/);
        assert.ok(f.view().text.includes(useful));
        if (reason === "restart") await f.restart();
        else
          await f.poll(
            f.message(reason === "off" ? "/memory off" : "/forget all"),
          );
        const values = f.store.all(
          "SELECT result FROM agent_runs UNION ALL SELECT text FROM outbox",
        );
        assert.equal(
          JSON.stringify(values).includes(useful),
          reason === "restart",
        );
        assert.equal(f.texts.filter((text) => text.includes(useful)).length, 1);
      } finally {
        await f.close();
      }
    }),
  );

test("Executor execute supports a content-only post-tool hook and a split final", () =>
  withDir("fio-execute-", async (dir) => {
    const calls = JSON.parse(
      JSON.stringify(executorCalls)
        .replaceAll("mcp__executor__call", "mcp__executor__execute")
        .replaceAll("executor: call", "executor: execute"),
    );
    for (const i of [1, 4])
      calls[i].rawInput = {
        code: "return await tools.synthetic.lookup({id:1})",
      };
    const hook = {
      sessionUpdate: "tool_call_update",
      toolCallId: "b",
      _meta: {
        claudeCode: {
          toolName: "mcp__executor__execute",
          toolResponse: { content: calls[5].rawOutput },
        },
      },
    };
    const f = fixture(
      dir,
      claudeEnv([
        chunk("Checking...", "p"),
        ...calls,
        hook,
        chunk("Há duas notícias.\n", "f"),
        chunk(useful, "f"),
      ]),
    );
    await f.start();
    try {
      await failedCron(f);
      assert.ok(f.texts[0].includes("Há duas notícias.\n" + useful));
      assert.doesNotMatch(f.view().text, /Checking\.\.\.|PRIVATE/);
      assert.ok(f.view().text.length < 4096);
      await f.poll(
        f.message("Correction: prefer current sources.", {
          reply_to_message: {
            message_id: 500,
            text: f.texts[0],
            chat,
            from: bot,
          },
        }),
      );
      assert.equal(
        readAgentLog(dir).filter((l) => l.method === "session/prompt").length,
        1,
      );
    } finally {
      await f.close();
    }
  }));

for (const delivery of ["failed", "uncertain"] as const)
  test(
    "cron report keeps execution separate from Telegram delivery: " + delivery,
    () =>
      withDir("fio-unverified-send-", async (dir) => {
        const f = fixture(dir, claudeEnv([...executorCalls, chunk(useful)]));
        await f.start();
        try {
          f.failDelivery(delivery);
          await failedCron(f);
          assert.match(f.view().text, /Succeeded/i);
          assert.match(
            f.view().text,
            new RegExp("Telegram: .*" + delivery, "i"),
          );
          await f.restart();
          await f.relay.tick();
          assert.equal(f.texts.length, delivery === "uncertain" ? 1 : 0);
          assert.equal(
            readAgentLog(dir).filter((line) => line.method === "session/prompt")
              .length,
            1,
          );
        } finally {
          await f.close();
        }
      }),
  );

test("Preview shows the final report without creating a run or delivery", () =>
  withDir("fio-unverified-preview-", async (dir) => {
    const f = fixture(dir, claudeEnv([...executorCalls, chunk(useful)]));
    await f.start();
    try {
      createSchedule(
        f.store,
        { bot: "test", chat_id: "42", timezone: "UTC" },
        "Check the edition",
        { afterMinutes: 5 },
        T0,
        {},
      );
      await f.poll(f.message("/crons"));
      await f.poll(f.callback(f.token(/Check the edition/)));
      await f.poll(f.callback(f.token(/^Preview$/)));
      await f.poll(f.callback(f.token(/Confirm preview/)));
      assert.match(f.view().text, /Preview[\s\S]*three new articles/);
      assert.deepEqual(f.store.all("SELECT * FROM agent_runs"), []);
      assert.deepEqual(f.store.all("SELECT * FROM outbox"), []);
      assert.deepEqual(f.texts, []);
    } finally {
      await f.close();
    }
  }));

scenario(
  "daily windows require one fresh private owner approval and cannot be edited or manually run",
  async (f) => {
    const windows = () => f.store.all("SELECT * FROM schedules");
    await f.send("/crons");
    await f.choose(/Daily agent window/);
    await f.reply("07:00-22:00/30m | Missing count");
    assert.match(f.texts.at(-1)!, /Invalid grid/);
    const input = "07:00-22:00/30m 31 | Summarize briefing.txt";
    await f.send(input, {
      forward_date: 1,
      reply_to_message: {
        message_id: f.view().message_id,
        date: 1,
        from: bot,
        chat,
      },
    });
    assert.match(f.texts.at(-1)!, /expired/);
    await f.reply(input);
    assert.match(f.view().text, /31 total slots.*\nFirst: 2026-12-12T20:30/);
    assert.match(f.view().text, /paid.*\nSummarize briefing.txt/);
    const approve = f.token(/Approve agent window/);
    await f.poll(
      f.callback(approve, {}, { ...owner, id: 100 }),
      f.callback(
        approve,
        { chat: { ...chat, id: 100 } },
        { ...owner, id: 100 },
      ),
      f.callback(approve, { from: { ...bot, id: 456 } }),
      f.callback(approve, { message_thread_id: 1 }),
      f.callback(approve, { message_id: 999 }),
    );
    assert.equal(windows().length, 0);
    await f.click(approve);
    assert.equal(windows().length, 1);
    assert.doesNotMatch(JSON.stringify(f.view()), /Run now|Preview|Edit/);
    await f.click(approve);
    assert.equal(windows().length, 1);
    await f.choose(/Pause/);
    const resume = f.token(/Reapprove/);
    f.clock.now += 15 * 60000;
    await f.relay.tick();
    await f.click(resume);
    assert.match(f.texts.at(-1)!, /expired/);
    await f.send("/crons");
    await f.choose(/Summarize/);
    assert.match(f.view().text, /Paused.*\n.*30 total/);
    await f.choose(/Reapprove/);
    assert.match(f.view().text, /Active/);
    await f.restart(456);
    assert.equal(windows().length, 0);
  },
);

scenario(
  "a delivery watch needs approval, sends one fixed notice on a match and ignores its own failed notice",
  async (f) => {
    await f.send("/crons");
    await f.choose(/Watch deliveries/);
    await f.reply("17:30-19:00/30m 4 | arbitrary prompt");
    assert.match(f.texts.at(-1)!, /Invalid grid/);
    await f.reply("17:30-19:00/30m 4");
    assert.match(f.view().text, /No agent/);
    assert.deepEqual(f.runs(), []);
    await f.choose(/Enable delivery watch/);
    f.clock.now += 15 * 60000;
    await f.relay.tick();
    assert.deepEqual(f.runs(), []);
    await f.send("/crons once 1 Synthetic");
    f.failDelivery("failed");
    f.clock.now += 60000;
    await f.relay.tick();
    f.clock.now += 29 * 60000;
    await f.relay.tick();
    f.failDelivery(undefined);
    f.clock.now += 30 * 60000;
    await f.relay.tick();
    assert.deepEqual(
      f.runs().map((r) => r.state),
      ["failed", "failed"],
    );
    const notice = f.runs().find((row) => row.text !== "Synthetic")!;
    assert.match(notice.text, /scheduled delivery/);
    assert.doesNotMatch(notice.text, /Synthetic/);
  },
);

for (const denied of [false, true])
  test(`daily window: fresh ACP session, no MCP and ${denied ? "no permission grant" : "silent NOTHING"}`, () =>
    withDir("fio-window-", async (dir) => {
      const f = fixture(
        dir,
        denied ? { FAKE_PROBE_PERMISSION: "1" } : { FAKE_RESPONSE: "NOTHING" },
      );
      await f.start();
      try {
        await f.send("/crons");
        await f.choose(/Daily agent window/);
        await f.reply("17:30-18:00/30m 2 | Summarize briefing.txt");
        await f.choose(/Approve agent window/);
        for (const minutes of [15, 30]) {
          f.clock.now += minutes * 60000;
          await Promise.all([f.relay.tick(), f.relay.tick()]);
          await f.relay.idle();
        }
        const log = readAgentLog(dir);
        assert.deepEqual(
          log
            .filter((x) => x.method === "session/new")
            .map((x) => x.params.mcpServers),
          [[], []],
        );
        assert.equal(
          log.some((x) => x.method === "session/load"),
          false,
        );
        assert.deepEqual(
          log
            .filter((x) => x.method === "probe/permission")
            .map((x) => x.params.outcome),
          denied ? ["cancelled", "cancelled"] : [],
        );
        assert.deepEqual(
          f.store
            .all<{ state: string }>("SELECT state FROM agent_runs ORDER BY id")
            .map((row) => row.state),
          denied ? ["failed", "failed"] : ["silent", "silent"],
        );
        assert.equal(f.runs().length, denied ? 2 : 0);
        assert.equal(f.store.get("SELECT 1 FROM schedules"), undefined);
      } finally {
        await f.close();
      }
    }));
