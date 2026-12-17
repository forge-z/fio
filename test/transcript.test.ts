import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Transcript } from "../src/memory/transcript.js";

const scope = {
  bot: "alpha",
  channel: "telegram",
  chatId: "42",
  senderId: "42",
};
const day = 86_400_000;
function fixture(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  return { db, history: new Transcript(db) };
}

test("Total Recall preserves original text, orders ties and filters roles and all keywords", (t) => {
  const { db, history } = fixture(t);
  const quote = "  Orçamento da Metalpar\nR$ 18.430  ";
  history.append(scope, "user", quote, 1);
  history.append(scope, "assistant", "Metalpar sem preço", 1);
  const reopened = new Transcript(db);
  assert.deepEqual(reopened.search(scope, "metalpar ORCAMENTO", 2), [
    { id: 1, role: "user", text: quote, at: 1 },
  ]);
  assert.deepEqual(
    reopened.search(scope, "metalpar", 2).map((row) => row.role),
    ["assistant", "user"],
  );
  assert.deepEqual(
    reopened.search(scope, "metalpar", 2, "user").map((row) => row.text),
    [quote],
  );
  assert.deepEqual(reopened.search(scope, "  ", 2), []);
});

test("search and deletion never cross bot, channel, chat or sender", (t) => {
  const { history } = fixture(t);
  history.append(scope, "user", "Café quente", 1);
  history.append(scope, "assistant", "Café frio", 1);
  for (const key of Object.keys(scope)) {
    const other = { ...scope, [key]: "other" };
    assert.deepEqual(history.search(other, "cafe", 1), []);
    assert.equal(history.forget(other), 0);
  }
  assert.equal(history.forget(scope, " "), 0);
  assert.equal(history.forget(scope, "quente cafe"), 1);
  assert.equal(history.search(scope, "cafe", 1)[0].text, "Café frio");
  assert.equal(history.forget(scope), 1);
  assert.deepEqual(history.search(scope, "cafe", 1), []);
});

test("unsafe and oversized messages never reach storage", (t) => {
  const { history, db } = fixture(t);
  history.append(scope, "user", "password=supersecret", 1);
  history.append(scope, "assistant", "Bearer abcdefghijklmnopqrstuvwxyz", 1);
  history.append(scope, "user", "é".repeat(4001), 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM transcripts").get()?.n, 0);
});

test("history caps stored rows and hits, expires on read and prunes per bot", (t) => {
  const { history } = fixture(t);
  for (let i = 0; i <= 2000; i++)
    history.append(scope, "user", i === 0 ? "orchid first" : "orchid " + i, 1);
  assert.equal(history.search(scope, "orchid", 1).length, 8);
  assert.deepEqual(history.search(scope, "orchid first", 1), []);
  const other = { ...scope, bot: "second" };
  history.append(other, "user", "orchid", 1);
  assert.deepEqual(history.search(scope, "orchid", 91 * day), []);
  assert.equal(history.prune(scope.bot, 91 * day), 2000);
  assert.equal(history.forget(other), 1);
});

test("lookup by id is scoped and expires with search", (t) => {
  const { history } = fixture(t);
  const id = history.append(scope, "user", "Remember the lighthouse.", 1);
  assert.equal(typeof id, "number");
  assert.deepEqual(history.read(scope, id!, 2), {
    id,
    role: "user",
    text: "Remember the lighthouse.",
    at: 1,
  });
  assert.equal(
    history.read({ ...scope, senderId: "other" }, id!, 2),
    undefined,
  );
  assert.equal(history.read(scope, id!, 91 * day), undefined);
});

test("Smart Cron context is scoped to deliveries within the window after the previous user message", (t) => {
  const { history } = fixture(t);
  const now = 3 * day;
  history.append(
    scope,
    "assistant",
    "Before the prior user message",
    now - 10,
    1,
  );
  history.append(scope, "user", "Prior message", now - 9);
  history.append(scope, "assistant", "Outside the time window", now - day, 2);
  history.append(scope, "assistant", "Not a cron delivery", now - 7);
  const delivery = history.append(
    scope,
    "assistant",
    "Today's status",
    now - 2,
    3,
  )!;
  const before = history.append(scope, "user", "First in the batch", now - 1)!;
  const between = history.append(scope, "assistant", "Latest status", now, 3)!;
  const through = history.append(scope, "user", "Last in the batch", now)!;
  history.append(scope, "assistant", "After the batch", now, 3);
  assert.deepEqual(
    history.cronDeliveries(scope, before, through, 0, now - day),
    [
      { id: between, text: "Latest status", at: now, cronId: 3 },
      { id: delivery, text: "Today's status", at: now - 2, cronId: 3 },
    ],
  );
  for (const key of Object.keys(scope))
    assert.deepEqual(
      history.cronDeliveries(
        { ...scope, [key]: "other" },
        before,
        through,
        0,
        now - day,
      ),
      [],
    );
  assert.deepEqual(
    history.cronDeliveries(scope, before, through, between, now - day),
    [],
  );
  assert.deepEqual(
    history.relevant(scope, "status", through, now, { id: 0, at: 0 }),
    [],
  );
  assert.ok(
    history
      .recent(scope, 0, through, now, 12)
      .every((row) => !row.text.includes("status")),
  );
});

test("existing SQLite transcripts gain the Smart Cron marker without losing history", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE transcripts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot TEXT NOT NULL, channel TEXT NOT NULL, chat_id TEXT NOT NULL, sender_id TEXT NOT NULL,
      role TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL
    );
    INSERT INTO transcripts(bot,channel,chat_id,sender_id,role,text,at)
      VALUES ('alpha','telegram','42','42','user','Legacy note',1);
  `);
  const history = new Transcript(db);
  const id = history.append(scope, "assistant", "Cron report", 2, 7)!;
  assert.deepEqual(new Transcript(db).read(scope, id, 3), {
    id,
    role: "assistant",
    text: "Cron report",
    at: 2,
    cronId: 7,
  });
  assert.equal(history.read(scope, 1, 3)?.text, "Legacy note");
});

test("relevant excerpts are scoped, bounded and match whole references before the current turn", (t) => {
  const { history } = fixture(t);
  const append = (text: string, at = 90 * day) =>
    history.append(scope, "assistant", text, at)!;
  append("Bling: nota 4961 expirou.", 1);
  const reset = { at: 0, id: append("Bling: nota 4961 antes da sessão.") };
  append("Bling: nota 14961 não é a mesma.");
  for (const key of Object.keys(scope))
    history.append(
      { ...scope, [key]: "other" },
      "assistant",
      "Bling: nota 4961 fora do escopo.",
      90 * day,
    );
  const wanted = append(
    "Informação adicional. ".repeat(50) + "Bling: nota 4961 em revisão.",
  );
  const current = append("Bling: nota 4961 é a mensagem atual.");
  const result = history.relevant(
    scope,
    "O que aconteceu com a nota 4961 no Bling?",
    current,
    90 * day + 2,
    reset,
  );
  assert.deepEqual(
    result.map(({ id }) => id),
    [wanted],
  );
  assert.match(result[0].text, /^….*Bling: nota 4961 em revisão\.$/);

  for (let index = 0; index < 5; index++)
    append("Vistoria hidráulica completa: " + index);
  assert.equal(
    history.relevant(
      scope,
      "Como ficou a vistoria hidraulica?",
      Infinity,
      90 * day + 2,
      reset,
    ).length,
    3,
  );
});
