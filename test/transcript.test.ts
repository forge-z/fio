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
