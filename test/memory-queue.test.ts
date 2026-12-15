import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.js";
import { Transcript } from "../src/memory/transcript.js";
import { Curator } from "../src/memory/curator.js";
import { SemanticQueue } from "../src/memory/queue.js";

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const store = new Store(":memory:");
  const history = new Transcript(store.db);
  const calls: string[] = [],
    applied: string[] = [],
    warnings: string[] = [];
  const state = {
    now: 0,
    run: async (_signal: AbortSignal) => "ok",
    extra: "",
  };
  function queue(bot = "a") {
    const q = new SemanticQueue(
      store,
      bot,
      () => state.now,
      async (prompt, signal) => {
        calls.push(prompt);
        return state.run(signal);
      },
      (_, inputs) => ({
        prompt: inputs.map((i) => i.text).join("|") + state.extra,
        apply: (output) => {
          applied.push(output);
        },
      }),
      (line) => warnings.push(line),
    );
    t.after(() => q.close());
    return q;
  }
  function add(
    name: string,
    text: string,
    bot = "a",
    role: "assistant" | "user" = "user",
  ) {
    const scope = { bot, channel: "test", chatId: name, senderId: name };
    const owner = new Curator(store, bot, "UTC").owner(scope).id;
    const id = history.append(scope, role, text, state.now)!;
    return { owner, id };
  }
  t.after(() => store.close());
  async function tick(q: SemanticQueue) {
    q.schedule();
    q.schedule();
    t.mock.timers.tick(1000);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return { store, calls, applied, warnings, queue, state, add, tick };
}

test("restart coalesces a burst of up to six same-owner messages", async (t) => {
  const { add, queue, tick, calls, applied } = fixture(t);
  const q = queue();
  for (const name of ["one", "two", "one", "one", "one", "one", "one", "one"]) {
    const { owner, id } = add(name, name);
    q.enqueue(owner, id);
  }
  q.schedule();
  q.close();
  await tick(queue());
  assert.deepEqual(calls, ["one|one|one|one|one|one"]);
  assert.deepEqual(applied, ["ok"]);
});

for (const mode of [
  "wrong owner",
  "wrong bot",
  "assistant",
  "revision",
  "disabled",
  "unsafe",
  "oversize",
  "expired",
]) {
  test("filters before submission: " + mode, async (t) => {
    const { queue, add, tick, calls, store, state } = fixture(t);
    const q = queue();
    const { owner, id } = add("one", "example");
    let source = id;
    if (mode === "wrong owner") source = add("two", "other").id;
    if (mode === "wrong bot") source = add("one", "other", "b").id;
    if (mode === "assistant") source = add("one", "reply", "a", "assistant").id;
    q.enqueue(owner, source);
    if (mode === "revision") store.run("UPDATE memory_owners SET revision=1");
    if (mode === "disabled") store.run("UPDATE memory_owners SET enabled=0");
    if (mode === "unsafe" || mode === "oversize")
      store.run(
        "UPDATE transcripts SET text=?",
        mode === "unsafe" ? "never remember this" : "á".repeat(1501),
      );
    if (mode === "expired") state.now = 90 * 86400000;
    await tick(q);
    assert.deepEqual(calls, []);
  });
}
test("limits total UTF-8 bytes and leaves remaining inputs queued", async (t) => {
  const { add, queue, tick, calls, state } = fixture(t);
  const q = queue();
  const value = "á".repeat(350);
  for (let i = 0; i < 5; i++) {
    const { owner, id } = add("one", value);
    q.enqueue(owner, id);
  }
  await tick(q);
  assert.equal(calls[0]?.split("|").length, 4);
  state.now += 15000;
  await tick(q);
  assert.equal(calls[1], value);
});

test("rolling spend cap survives restart and failed attempts per bot", async (t) => {
  const { queue, add, tick, calls, state, warnings } = fixture(t);
  const q = queue();
  for (let i = 0; i < 25; i++) {
    const { owner, id } = add(String(i), "message " + i);
    q.enqueue(owner, id);
  }
  state.run = async () => {
    throw Error("private");
  };
  await tick(q);
  q.close();
  const resumed = queue();

  for (let i = 1; i <= 24; i++) {
    state.now = 15000 * i;
    await tick(resumed);
  }
  assert.equal(calls.length, 24);
  assert.equal(calls[23], "message 23");
  assert.ok(!warnings.join("").includes("private"));
  const other = queue("b");
  const { owner, id } = add("0", "different", "b");
  other.enqueue(owner, id);
  await tick(other);
  assert.equal(calls.at(-1), "different");
  state.now = 86400000;
  await tick(resumed);
  assert.equal(calls.at(-1), "message 24");
});
test("15 second spacing survives restart", async (t) => {
  const { queue, add, tick, calls, state } = fixture(t);
  const q = queue();
  for (const name of ["one", "two"]) {
    const { owner, id } = add(name, name);
    q.enqueue(owner, id);
  }
  await tick(q);
  q.close();
  state.now = 14999;
  await tick(queue());
  assert.equal(calls.length, 1);
});

for (const mode of [
  "revision",
  "disabled",
  "role",
  "scope",
  "deleted",
  "edited",
  "close",
  "invalidate",
  "timeout",
  "output",
  "prompt",
]) {
  test("discards stale or oversized result: " + mode, async (t) => {
    const { queue, add, tick, calls, applied, state, store } = fixture(t);
    const q = queue();
    const { owner, id } = add("one", "example");
    q.enqueue(owner, id);
    let finish!: (value: string) => void;
    let signal!: AbortSignal;
    state.run = (s) => {
      signal = s;
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    if (mode === "prompt") state.extra = "á".repeat(4000);
    await tick(q);
    if (mode === "prompt") {
      assert.equal(calls.length, 0);
      return;
    }
    assert.equal(calls.length, 1);
    if (mode === "revision") store.run("UPDATE memory_owners SET revision=1");
    if (mode === "disabled") store.run("UPDATE memory_owners SET enabled=0");
    if (mode === "role") store.run("UPDATE transcripts SET role='assistant'");
    if (mode === "scope") store.run("UPDATE transcripts SET channel='other'");
    if (mode === "deleted") store.run("DELETE FROM transcripts");
    if (mode === "edited") store.run("UPDATE transcripts SET text='different'");
    if (mode === "close") q.close();
    if (mode === "invalidate") q.invalidate(owner);
    if (mode === "timeout") t.mock.timers.tick(60000);
    finish(mode === "output" ? "á".repeat(8000) : "ok");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(applied.length, 0);
    if (["close", "invalidate", "timeout"].includes(mode))
      assert.ok(signal.aborted);
  });
}
test("single flight and invalidation of pending work", async (t) => {
  const { queue, add, tick, state, calls } = fixture(t);
  const q = queue();
  for (const name of ["one", "two", "three"]) {
    const { owner, id } = add(name, name);
    q.enqueue(owner, id);
    if (name === "two") q.invalidate(owner);
  }
  let finish!: (value: string) => void;
  state.run = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  await tick(q);
  state.now = 15000;
  await tick(q);
  assert.deepEqual(calls, ["one"]);
  finish("ok");
  await new Promise<void>((resolve) => setImmediate(resolve));
  state.run = async () => "ok";
  await tick(q);
  assert.deepEqual(calls, ["one", "three"]);
});

test("an oversized prompt shrinks the batch before reserving and never loses the rest", async (t) => {
  const { queue, add, tick, calls, state, store } = fixture(t);
  const q = queue();
  for (const text of ["a".repeat(900), "b".repeat(900), "c".repeat(900)]) {
    const { owner, id } = add("one", text);
    q.enqueue(owner, id);
  }
  // The fake prompt is the joined inputs plus this extra: two inputs overflow.
  state.extra = "x".repeat(6_500);
  await tick(q);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].split("|").length, 1);
  const reserved = () =>
    store.get<{ n: number }>("SELECT count(*) n FROM semantic_calls")!.n;
  assert.equal(reserved(), 1);
  assert.equal(
    store.get<{ n: number }>("SELECT count(*) n FROM semantic_inbox")!.n,
    2,
  );
  // An input that can never fit is dropped without spending a call.
  state.extra = "x".repeat(7_500);
  state.now += 15_000;
  await tick(q);
  assert.equal(calls.length, 1);
  assert.equal(reserved(), 1);
});

test("one owner's backlog is bounded and owners alternate", async (t) => {
  const { queue, add, tick, calls, state, store } = fixture(t);
  const q = queue();
  for (let i = 0; i < 30; i++) {
    const { owner, id } = add("busy", "busy " + i);
    q.enqueue(owner, id);
  }
  const quiet = add("quiet", "quiet 0");
  q.enqueue(quiet.owner, quiet.id);
  assert.equal(
    store.get<{ n: number }>(
      "SELECT count(*) n FROM semantic_inbox WHERE owner<>?",
      quiet.owner,
    )!.n,
    24,
  );
  await tick(q);
  state.now += 15_000;
  await tick(q);
  assert.match(calls[0], /^busy 6\|/);
  assert.equal(calls[1], "quiet 0");
});
