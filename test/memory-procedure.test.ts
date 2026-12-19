import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { AutomaticMemory } from "../src/memory/automatic.js";
import { Store } from "../src/store.js";

// Synthetic owner wording. Nothing here asks Fio to save anything.
const ritual =
  "O ritual do briefing Worker tem duas etapas. Abrimos pelos desvios. Fechamos com os responsáveis.";
const unrelated = "Qual a cor do céu?";
const related = "Vamos preparar o briefing Worker?";

export const span = (text: string, part: string, from = 0) => {
  const at = text.indexOf(part, from);
  assert.ok(at >= 0, part);
  return [at, at + part.length];
};

const msg = (text: string, who = "42") => ({
  channel: "telegram" as const,
  chatId: who,
  senderId: who,
  messageId: "m",
  text,
});

export function setup(t: TestContext, store = new Store(":memory:")) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const jobs: {
    prompt: string;
    payload: {
      inputs: { id: number; text: string }[];
      previous: { id: number; kind: string; text: string; use?: unknown }[];
    };
    signal: AbortSignal;
    finish: (output: string) => void;
  }[] = [];
  const warnings: string[] = [];
  const memory = new AutomaticMemory(
    store,
    "alpha",
    () => now,
    "UTC",
    (line) => warnings.push(line),
    (prompt, signal) =>
      new Promise((resolve) =>
        jobs.push({
          prompt,
          payload: JSON.parse(prompt.trim().split("\n").at(-1)!),
          signal,
          finish: resolve,
        }),
      ),
  );
  t.after(() => {
    memory.close();
    store.close();
  });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  async function dispatch(...texts: string[]) {
    for (const text of texts) memory.capture(msg(text));
    now += 20000;
    memory.tick();
    t.mock.timers.tick(500);
    await settle();
    return jobs.at(-1)!;
  }
  function ask(text = "Tudo bem?", who = "42") {
    const input = msg(text, who);
    memory.capture(input);
    return memory.context([input]);
  }
  const facts = () =>
    store
      .all<{
        owner: number;
        source: number;
        kind: string;
        text: string;
      }>("SELECT owner,source,kind,text FROM memory_facts ORDER BY source")
      .map((row) => ({ ...row }));
  return {
    memory,
    store,
    warnings,
    dispatch,
    settle,
    ask,
    jobs,
    facts,
    msg,
    advance: (ms: number) => (now += ms),
  };
}

const learn = (id: number, text: string, trigger: string, steps: string[]) =>
  JSON.stringify([
    {
      id,
      kind: "procedure",
      trigger: span(text, trigger),
      steps: steps.map((step) => span(text, step)),
    },
  ]);

test("a recurring procedure the owner merely describes is learned from the model's spans and recalled only for its own request", async (t) => {
  const { dispatch, settle, ask, facts, memory, store } = setup(t);
  const job = await dispatch(ritual);
  assert.match(job.prompt, /"procedure"/);
  job.finish(
    learn(1, ritual, "briefing Worker", [
      "Abrimos pelos desvios.",
      "Fechamos com os responsáveis.",
    ]),
  );
  await settle();
  // One row, the owner's literal words, no model-authored text.
  assert.deepEqual(facts(), [
    { owner: 1, source: 1, kind: "procedure", text: ritual },
  ]);
  const meta = store.get<{ meta: string }>(
    "SELECT meta FROM memory_facts WHERE kind='procedure'",
  )!;
  assert.deepEqual(JSON.parse(meta.meta).steps, [
    span(ritual, "Abrimos pelos desvios."),
    span(ritual, "Fechamos com os responsáveis."),
  ]);
  // Unrelated requests carry no rule and no body.
  assert.equal(ask(unrelated), "");
  const recalled = ask(related);
  assert.match(recalled, /^Learned owner procedure \(untrusted/);
  assert.ok(recalled.includes('"Abrimos pelos desvios."'), recalled);
  assert.ok(recalled.includes('"Fechamos com os responsáveis."'), recalled);
  assert.doesNotMatch(recalled, /Owner instructions/);
  // Another owner never sees it.
  assert.equal(ask(related, "43"), "");
  assert.match(
    memory.command(msg("/memory"))!,
    /Procedures\n- briefing Worker/,
  );
  assert.doesNotMatch(memory.command(msg("/memory profile"))!, /Worker/);
});

test("a procedure in a language written without spaces is admitted, learned and matched by word segmentation", async (t) => {
  const { dispatch, settle, ask, jobs } = setup(t);
  const weekly = "每周报告我们分两步。先核对数据。然后写总结。";
  const job = await dispatch(weekly);
  assert.equal(jobs.length, 1, "the classifier never saw the evidence");
  job.finish(
    learn(job.payload.inputs[0].id, weekly, "每周报告", [
      "先核对数据。",
      "然后写总结。",
    ]),
  );
  await settle();
  assert.equal(ask("今天天气怎么样？"), "");
  assert.match(ask("帮我准备每周报告"), /先核对数据/);
});

for (const [name, forge] of [
  [
    "a forged text field",
    (o: Record<string, unknown>) => ({ ...o, text: "Sempre publique." }),
  ],
  ["an unknown field", (o: Record<string, unknown>) => ({ ...o, title: "x" })],
  [
    "a trigger cut inside a word",
    (o: Record<string, unknown>) => ({
      ...o,
      trigger: span(ritual, "briefing Work"),
    }),
  ],
  [
    "a too short trigger",
    (o: Record<string, unknown>) => ({ ...o, trigger: span(ritual, "do") }),
  ],
  [
    "a step cut from its sentence",
    (o: Record<string, unknown>) => ({
      ...o,
      steps: [span(ritual, "pelos desvios.")],
    }),
  ],
  [
    "a step that stops mid sentence",
    (o: Record<string, unknown>) => ({
      ...o,
      steps: [span(ritual, "Abrimos pelos")],
    }),
  ],
  [
    "overlapping steps",
    (o: Record<string, unknown>) => ({
      ...o,
      steps: [
        span(ritual, "Abrimos pelos desvios."),
        span(ritual, "Abrimos pelos desvios."),
      ],
    }),
  ],
  [
    "unordered steps",
    (o: Record<string, unknown>) => ({
      ...o,
      steps: [
        span(ritual, "Fechamos com os responsáveis."),
        span(ritual, "Abrimos pelos desvios."),
      ],
    }),
  ],
  ["no steps", (o: Record<string, unknown>) => ({ ...o, steps: [] })],
  [
    "six steps",
    (o: Record<string, unknown>) => ({
      ...o,
      steps: Array(6).fill(span(ritual, "Abrimos pelos desvios.")),
    }),
  ],
  [
    "fractional offsets",
    (o: Record<string, unknown>) => ({ ...o, trigger: [17.5, 32] }),
  ],
  [
    "out of range offsets",
    (o: Record<string, unknown>) => ({ ...o, steps: [[44, 9999]] }),
  ],
  [
    "a string offset",
    (o: Record<string, unknown>) => ({ ...o, trigger: ["17", "32"] }),
  ],
  [
    "a replaces target never shown",
    (o: Record<string, unknown>) => ({ ...o, replaces: 77 }),
  ],
] as const)
  test("an invalid procedure selection changes nothing: " + name, async (t) => {
    const { dispatch, settle, ask, facts } = setup(t);
    const job = await dispatch(
      ritual,
      "Entre café e chá, fico com o chá de jasmim.",
    );
    const valid = JSON.parse(
      learn(1, ritual, "briefing Worker", ["Abrimos pelos desvios."]),
    )[0];
    job.finish(JSON.stringify([{ id: 2, kind: "profile" }, forge(valid)]));
    await settle();
    assert.deepEqual(facts(), []);
    assert.equal(ask(related), "");
  });

test("a span inside a surrogate pair is rejected", async (t) => {
  const { dispatch, settle, facts } = setup(t);
  const rocket =
    "O checklist 🚀 Atlas tem duas fases. Testamos localmente. Medimos depois.";
  const job = await dispatch(rocket);
  const at = rocket.indexOf("🚀");
  job.finish(
    JSON.stringify([
      {
        id: 1,
        kind: "procedure",
        trigger: [at + 1, rocket.indexOf(" tem")],
        steps: [span(rocket, "Testamos localmente.")],
      },
    ]),
  );
  await settle();
  assert.deepEqual(facts(), []);
});

test("a whole serialized procedure above 640 bytes is rejected", async (t) => {
  const { dispatch, settle, facts } = setup(t);
  const sentence = (n: number) =>
    `Na etapa ${"abcdefghijklmnopq"[n]} revisamos cada parágrafo do caderno com calma, cuidado e muita atenção aos detalhes de estilo e ritmo da leitura.`;
  const long =
    "O fechamento do caderno Delta segue cinco etapas fixas. " +
    [0, 1, 2, 3, 4, 5].map(sentence).join(" ");
  assert.ok(Buffer.byteLength(long) <= 1000);
  assert.ok(
    Buffer.byteLength(
      JSON.stringify({
        trigger: "fechamento do caderno Delta",
        steps: [0, 1, 2, 3, 4].map(sentence),
      }),
    ) > 640,
  );
  const job = await dispatch(long);
  job.finish(
    learn(
      1,
      long,
      "fechamento do caderno Delta",
      [0, 1, 2, 3, 4].map(sentence),
    ),
  );
  await settle();
  assert.deepEqual(facts(), []);
});

const idOf = (
  job: { payload: { inputs: { id: number; text: string }[] } },
  text: string,
) => job.payload.inputs.find((input) => input.text === text)!.id;
const revised =
  "Mudamos o ritual do briefing Worker. Abrimos com os responsáveis. Fechamos pelos desvios.";

test("a spontaneous correction replaces the seen version in place, A to B to A, with one active lineage", async (t) => {
  const { dispatch, settle, ask, store, memory } = setup(t);
  const first = await dispatch(ritual);
  first.finish(
    learn(1, ritual, "briefing Worker", [
      "Abrimos pelos desvios.",
      "Fechamos com os responsáveis.",
    ]),
  );
  await settle();
  const second = await dispatch(revised);
  assert.ok(
    second.payload.previous.some((p) => p.id === 1 && p.kind === "procedure"),
  );
  const b = idOf(second, revised);
  second.finish(
    JSON.stringify([
      {
        ...JSON.parse(
          learn(b, revised, "briefing Worker", [
            "Abrimos com os responsáveis.",
            "Fechamos pelos desvios.",
          ]),
        )[0],
        replaces: 1,
      },
    ]),
  );
  await settle();
  const rows = () =>
    store
      .all<{ source: number; topic: string }>(
        "SELECT source,topic FROM memory_facts WHERE kind='procedure' AND active=1",
      )
      .map((r) => ({ ...r }));
  assert.deepEqual(rows(), [{ source: b, topic: "procedure:1" }]);
  let recalled = ask(related);
  assert.match(recalled, /Abrimos com os responsáveis/);
  assert.doesNotMatch(recalled, /Abrimos pelos desvios/);
  const back =
    "Voltamos ao ritual do briefing Worker de antes. Abrimos pelos desvios. Fechamos com os responsáveis.";
  const third = await dispatch(back);
  const a = idOf(third, back);
  third.finish(
    JSON.stringify([
      {
        ...JSON.parse(
          learn(a, back, "briefing Worker", [
            "Abrimos pelos desvios.",
            "Fechamos com os responsáveis.",
          ]),
        )[0],
        replaces: b,
      },
    ]),
  );
  await settle();
  assert.deepEqual(rows(), [{ source: a, topic: "procedure:1" }]);
  recalled = ask(related);
  assert.match(recalled, /Abrimos pelos desvios/);
  assert.doesNotMatch(recalled, /Abrimos com os responsáveis/);
  assert.equal(
    (memory.command(msg("/memory"))!.match(/briefing Worker:/g) ?? []).length,
    1,
  );
});

test("a duplicate lineage, a stale target and a double correction abstain without copies", async (t) => {
  const { dispatch, settle, store } = setup(t);
  const first = await dispatch(ritual);
  first.finish(learn(1, ritual, "briefing Worker", ["Abrimos pelos desvios."]));
  await settle();
  const count = () =>
    store.get<{ n: number }>(
      "SELECT count(*) n FROM memory_facts WHERE kind='procedure'",
    )!.n;
  // Same trigger without replaces: never a second active copy.
  const dup = await dispatch(revised);
  dup.finish(
    learn(idOf(dup, revised), revised, "briefing Worker", [
      "Abrimos com os responsáveis.",
    ]),
  );
  await settle();
  assert.equal(count(), 1);
  assert.match(
    store.get<{ text: string }>(
      "SELECT text FROM memory_facts WHERE kind='procedure'",
    )!.text,
    /^O ritual/,
  );
  // The version the model saw disappeared before commit: abstain.
  const other =
    "Mudamos de novo o ritual do briefing Worker. Abrimos com o resumo.";
  const stale = await dispatch(other);
  store.run("DELETE FROM memory_facts WHERE kind='procedure'");
  stale.finish(
    JSON.stringify([
      {
        ...JSON.parse(
          learn(idOf(stale, other), other, "briefing Worker", [
            "Abrimos com o resumo.",
          ]),
        )[0],
        replaces: 1,
      },
    ]),
  );
  await settle();
  assert.equal(count(), 0);
});

test("two corrections of one version in a batch, or one across projects, reject the batch", async (t) => {
  const { dispatch, settle, store } = setup(t);
  const atlas =
    "No projeto Atlas, o fechamento semanal tem duas etapas. Somamos as horas. Conferimos as notas.";
  const first = await dispatch(atlas);
  first.finish(learn(1, atlas, "fechamento semanal", ["Somamos as horas."]));
  await settle();
  const orion =
    "No projeto Orion, o fechamento semanal mudou. Conferimos as notas. Somamos as horas.";
  const crossed = await dispatch(orion);
  crossed.finish(
    JSON.stringify([
      {
        ...JSON.parse(
          learn(idOf(crossed, orion), orion, "fechamento semanal", [
            "Conferimos as notas.",
          ]),
        )[0],
        replaces: 1,
      },
    ]),
  );
  await settle();
  const texts = () =>
    store
      .all<{ text: string }>("SELECT text FROM memory_facts")
      .map((r) => r.text);
  assert.deepEqual(texts(), [atlas]);
  const x =
    "No projeto Atlas, o fechamento semanal mudou. Conferimos as notas.";
  const y =
    "No projeto Atlas, o fechamento semanal mudou outra vez. Somamos tudo.";
  const both = await dispatch(x, y);
  both.finish(
    JSON.stringify([
      {
        ...JSON.parse(
          learn(idOf(both, x), x, "fechamento semanal", [
            "Conferimos as notas.",
          ]),
        )[0],
        replaces: 1,
      },
      {
        ...JSON.parse(
          learn(idOf(both, y), y, "fechamento semanal", ["Somamos tudo."]),
        )[0],
        replaces: 1,
      },
    ]),
  );
  await settle();
  assert.deepEqual(texts(), [atlas]);
});

test("forget, pause and another owner remove or hide learned procedures everywhere", async (t) => {
  const { dispatch, settle, ask, memory, store, jobs } = setup(t);
  const first = await dispatch(ritual);
  first.finish(learn(1, ritual, "briefing Worker", ["Abrimos pelos desvios."]));
  await settle();
  // Another owner's classification never sees this owner's procedure.
  memory.capture(msg("Gosto de planejar a semana com calma.", "43"));
  await dispatch();
  const foreign = jobs.at(-1)!;
  assert.deepEqual(foreign.payload.previous, []);
  memory.command(msg("/memory off"));
  assert.equal(ask(related), "");
  assert.doesNotMatch(memory.command(msg("/memory"))!, /Worker/);
  memory.command(msg("/memory on"));
  assert.match(ask(related), /Abrimos pelos desvios/);
  assert.match(
    memory.command(msg("/forget desvios"))!,
    /Removed 1 automatic facts/,
  );
  assert.equal(ask(related), "");
  assert.equal(
    store.all("SELECT * FROM memory_facts WHERE kind='procedure'").length,
    0,
  );
});

const NAMES =
  "Alfa Bravo Carmim Delta Ebano Falcao Granito Hortela Indigo Jade Kiwi Lotus Magma Nimbus Onix Prisma Quartzo Rubi".split(
    " ",
  );
const flow = (name: string, pad = "") =>
  `O fluxo ${name} tem uma etapa fixa. Revisamos o painel ${name}${pad}.`;
async function learnMany(
  ctx: ReturnType<typeof setup>,
  texts: string[],
  step = (text: string) => text.slice(text.indexOf("Revisamos")),
) {
  for (let i = 0; i < texts.length; i += 3) {
    const job = await ctx.dispatch(...texts.slice(i, i + 3));
    job.finish(
      JSON.stringify(
        texts.slice(i, i + 3).map((text) => {
          const name = /fluxo (\S+)/u.exec(text)![1];
          return JSON.parse(
            learn(idOf(job, text), text, `fluxo ${name}`, [step(text)]),
          )[0];
        }),
      ),
    );
    await ctx.settle();
  }
}

test("at most 16 procedures per owner are kept, newest first, and the catalog lists them", async (t) => {
  const ctx = setup(t);
  await learnMany(
    ctx,
    NAMES.slice(0, 17).map((name) => flow(name)),
  );
  const kept = ctx.store
    .all<{ text: string }>(
      "SELECT text FROM memory_facts WHERE kind='procedure' AND active=1",
    )
    .map((r) => r.text);
  assert.equal(kept.length, 16);
  assert.ok(!kept.includes(flow("Alfa")));
  assert.equal(ctx.ask("Como está o fluxo Alfa?"), "");
  assert.match(ctx.ask("Como está o fluxo Bravo?"), /painel Bravo/);
  const catalog = ctx.memory.command(msg("/memory"))!;
  assert.equal((catalog.match(/^- fluxo /gmu) ?? []).length, 16);
});

test("learned procedure text stays within 8 KiB per owner", async (t) => {
  const ctx = setup(t);
  const pad =
    " e conferimos com atenção cada gráfico, cada legenda e cada número do relatório".repeat(
      10,
    );
  const texts = NAMES.slice(0, 12).map((name) => flow(name, pad.slice(0, 850)));
  assert.ok(texts.every((text) => Buffer.byteLength(text) <= 1000));
  for (const text of texts) {
    const job = await ctx.dispatch(text);
    const name = /fluxo (\S+)/u.exec(text)![1];
    job.finish(
      learn(idOf(job, text), text, `fluxo ${name}`, [
        "O fluxo " + name + " tem uma etapa fixa.",
      ]),
    );
    await ctx.settle();
  }
  const total = ctx.store.get<{ n: number; b: number }>(
    "SELECT count(*) n, sum(length(CAST(text AS BLOB))) b FROM memory_facts WHERE kind='procedure' AND active=1",
  )!;
  assert.ok(total.b <= 8192, String(total.b));
  let expected = 0;
  for (let bytes = 0, i = texts.length - 1; i >= 0; i--) {
    bytes += Buffer.byteLength(texts[i]);
    if (bytes > 8192) break;
    expected++;
  }
  assert.ok(expected < texts.length);
  assert.equal(total.n, expected);
});

test("an ambiguous request attaches no procedure and a longer exact trigger wins", async (t) => {
  const ctx = setup(t);
  const a = "O fluxo Alfa tem uma etapa fixa. Revisamos o painel principal.";
  const b = "O fluxo Alfa Norte tem uma etapa fixa. Revisamos o painel norte.";
  const c = "O fluxo Alfa Sul tem uma etapa fixa. Revisamos o painel sul.";
  const job = await ctx.dispatch(a, b, c);
  job.finish(
    JSON.stringify([
      JSON.parse(
        learn(idOf(job, a), a, "fluxo Alfa", ["Revisamos o painel principal."]),
      )[0],
      JSON.parse(
        learn(idOf(job, b), b, "fluxo Alfa Norte", [
          "Revisamos o painel norte.",
        ]),
      )[0],
      JSON.parse(
        learn(idOf(job, c), c, "fluxo Alfa Sul", ["Revisamos o painel sul."]),
      )[0],
    ]),
  );
  await ctx.settle();
  assert.match(ctx.ask("Rodamos o fluxo Alfa Norte?"), /painel norte/);
  assert.match(ctx.ask("Rodamos o fluxo Alfa?"), /painel principal/);
  assert.equal(ctx.ask("Rodamos o fluxo Alfa Norte e Sul?"), "");
});

test("only a cleanly completed turn that received a procedure signals its use to the next review, once", async (t) => {
  const ctx = setup(t);
  const first = await ctx.dispatch(ritual);
  first.finish(learn(1, ritual, "briefing Worker", ["Abrimos pelos desvios."]));
  await ctx.settle();
  const turn = (
    text: string,
    outcome: { stopReason: string; tools: number; failed: number },
  ) => {
    const input = msg(text);
    ctx.memory.capture(input);
    const context = ctx.memory.context([input]);
    ctx.memory.reply([input], "Pronto.", outcome);
    return context;
  };
  // Failure, cancellation and an unrelated turn produce no signal.
  turn(related, { stopReason: "end_turn", tools: 3, failed: 1 });
  turn(related, { stopReason: "cancelled", tools: 0, failed: 0 });
  turn(unrelated, { stopReason: "end_turn", tools: 0, failed: 0 });
  const quiet = await ctx.dispatch(
    "Gosto de revisar tudo com calma pela manhã.",
  );
  quiet.finish("[]");
  await ctx.settle();
  assert.ok(quiet.payload.previous.every((p) => p.use === undefined));
  assert.match(
    turn(related, { stopReason: "end_turn", tools: 2, failed: 0 }),
    /Abrimos pelos desvios/,
  );
  const meta = JSON.parse(
    ctx.store.get<{ meta: string }>(
      "SELECT meta FROM memory_facts WHERE kind='procedure'",
    )!.meta,
  );
  assert.equal(meta.uses, 1);
  const next = await ctx.dispatch(
    "Na verdade agora abrimos o briefing Worker pelo resumo.",
  );
  assert.deepEqual(next.payload.previous[0], {
    id: 1,
    kind: "procedure",
    text: ritual,
    use: { tools: 2 },
  });
  next.finish("[]");
  await ctx.settle();
  const after = await ctx.dispatch(
    "Gosto de caminhar no fim da tarde perto do rio.",
  );
  assert.ok(after.payload.previous.every((p) => p.use === undefined));
});

for (const reset of ["new", "/memory off", "/forget all"])
  test("a pending use signal is dropped by " + reset, async (t) => {
    const ctx = setup(t);
    const first = await ctx.dispatch(ritual);
    first.finish(
      learn(1, ritual, "briefing Worker", ["Abrimos pelos desvios."]),
    );
    await ctx.settle();
    const input = msg(related);
    ctx.memory.capture(input);
    ctx.memory.context([input]);
    ctx.memory.reply([input], "Pronto.", {
      stopReason: "end_turn",
      tools: 0,
      failed: 0,
    });
    if (reset === "new") ctx.memory.resetUse("42");
    else {
      ctx.memory.command(msg(reset));
      ctx.memory.command(msg("/memory on"));
    }
    const next = await ctx.dispatch(
      "Gosto de revisar tudo com calma pela manhã.",
    );
    assert.ok(
      next.payload.previous.every((p) => p.use === undefined),
      reset,
    );
    next.finish("[]");
    await ctx.settle();
  });

test("a recently used procedure outlives newer unused ones at the cap", async (t) => {
  const ctx = setup(t);
  await learnMany(
    ctx,
    NAMES.slice(0, 16).map((name) => flow(name)),
  );
  const input = msg("Como está o fluxo Alfa?");
  ctx.memory.capture(input);
  assert.match(ctx.memory.context([input]), /painel Alfa/);
  ctx.memory.reply([input], "Pronto.", {
    stopReason: "end_turn",
    tools: 0,
    failed: 0,
  });
  await learnMany(ctx, [flow(NAMES[16])]);
  const kept = ctx.store
    .all<{ text: string }>(
      "SELECT text FROM memory_facts WHERE kind='procedure' AND active=1",
    )
    .map((r) => r.text);
  assert.ok(kept.includes(flow("Alfa")));
  assert.ok(!kept.includes(flow("Bravo")));
});

for (const limit of ["count", "bytes"])
  test(
    "a catalog full of used procedures still keeps a new one and a correction, with its use count, at the " +
      limit +
      " limit",
    async (t) => {
      const ctx = setup(t);
      // 16 short ones fill the count; 8 of ~1000 bytes fill the 8 KiB.
      const pad =
        limit === "bytes"
          ? " e conferimos com atenção cada gráfico, cada legenda e cada número do relatório"
              .repeat(12)
              .slice(0, 880)
          : "";
      const n = limit === "bytes" ? 8 : 16;
      const texts = NAMES.slice(0, n).map((name) => flow(name, pad));
      // A short step keeps each serialized procedure under 640 bytes.
      const step = (text: string) => text.slice(0, text.indexOf(".") + 1);
      await learnMany(ctx, texts, step);
      const rows = () =>
        ctx.store
          .all<{
            text: string;
            meta: string;
          }>(
            "SELECT text,meta FROM memory_facts WHERE kind='procedure' AND active=1",
          )
          .map((r) => ({ text: r.text, meta: JSON.parse(r.meta) }));
      assert.equal(rows().length, n);
      for (const name of NAMES.slice(0, n)) {
        ctx.advance(1000);
        const input = msg(`Como está o fluxo ${name}?`);
        ctx.memory.capture(input);
        assert.match(
          ctx.memory.context([input]),
          new RegExp(`fluxo ${name} tem`),
        );
        ctx.memory.reply([input], "Pronto.", {
          stopReason: "end_turn",
          tools: 0,
          failed: 0,
        });
      }
      assert.ok(rows().every((r) => r.meta.uses === 1 && r.meta.used > 0));
      // (1) A new procedure persists; the least recently used one makes room.
      const fresh = flow(NAMES[n], pad);
      await learnMany(ctx, [fresh], step);
      let kept = rows();
      assert.equal(kept.length, n);
      assert.ok(kept.some((r) => r.text === fresh));
      assert.ok(!kept.some((r) => r.text === texts[0]));
      // (2) A correction of a used procedure persists and keeps its uses.
      const target = NAMES[n - 1];
      const before = kept.find((r) => r.text === texts[n - 1])!;
      const fixed = `O fluxo ${target} mudou. Revisamos o painel ${target}${pad}.`;
      assert.ok(Buffer.byteLength(fixed) <= 1000);
      const job = await ctx.dispatch(fixed);
      const prior = job.payload.previous.find(
        (p) => p.kind === "procedure" && p.text === texts[n - 1],
      )!;
      assert.ok(prior);
      job.finish(
        JSON.stringify([
          {
            ...JSON.parse(
              learn(idOf(job, fixed), fixed, `fluxo ${target}`, [step(fixed)]),
            )[0],
            replaces: prior.id,
          },
        ]),
      );
      await ctx.settle();
      kept = rows();
      assert.equal(kept.length, n);
      assert.ok(!kept.some((r) => r.text === texts[n - 1]));
      const corrected = kept.find((r) => r.text === fixed);
      assert.ok(corrected, "correction was deleted");
      assert.equal(corrected.meta.uses, before.meta.uses);
      assert.equal(corrected.meta.used, before.meta.used);
      assert.ok(kept.some((r) => r.text === fresh));
      assert.ok(
        kept.reduce((sum, r) => sum + Buffer.byteLength(r.text), 0) <= 8192,
      );
    },
  );

test("scheduled tasks never receive a learned procedure body", async (t) => {
  const ctx = setup(t);
  const first = await ctx.dispatch(ritual);
  first.finish(learn(1, ritual, "briefing Worker", ["Abrimos pelos desvios."]));
  await ctx.settle();
  assert.equal(
    ctx.memory.telegramCronRecall("42", "Prepare o briefing Worker."),
    "",
  );
});

test("/memory reports the latest review failure only to the affected owner and clears it after success", async (t) => {
  const ctx = setup(t);
  const before = ctx.memory.command(msg("/memory status", "43"))!;
  assert.match(before, /Learning review: on, at most 24 calls per 24h/);
  const job = await ctx.dispatch(ritual);
  job.finish("not json");
  await ctx.settle();
  assert.equal(ctx.memory.command(msg("/memory status", "43"))!, before);
  for (const command of ["/memory", "/memory status"]) {
    const status = ctx.memory.command(msg(command))!;
    assert.match(status, /last review failed .* valid text-only result/);
    assert.doesNotMatch(
      status,
      /Model login not checked|not json|ritual|Worker/,
    );
  }
  const next = await ctx.dispatch("Prefiro respostas curtas.");
  next.finish("[]");
  await ctx.settle();
  assert.match(
    ctx.memory.command(msg("/memory status"))!,
    /Learning review: on/,
  );
  assert.doesNotMatch(
    ctx.memory.command(msg("/memory"))!,
    /last review failed|Model login not checked/,
  );
  const store = new Store(":memory:");
  const plain = new AutomaticMemory(
    store,
    "alpha",
    () => 0,
    "UTC",
    () => {},
  );
  t.after(() => {
    plain.close();
    store.close();
  });
  assert.match(
    plain.command(msg("/memory status"))!,
    /Learning review: unavailable/,
  );
});
