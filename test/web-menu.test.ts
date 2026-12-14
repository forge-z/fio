import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readWeb, saveWeb } from "../src/web/config.js";
import { webMenu } from "../src/web/menu.js";

async function run(
  t: TestContext,
  answers: string[],
  env: NodeJS.ProcessEnv = {},
  initial?: ReturnType<typeof readWeb>,
) {
  const dir = mkdtempSync(join(tmpdir(), "fio-menu-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lines: string[] = [];
  if (initial) saveWeb(dir, initial);
  const before = readWeb(dir);
  // The menu only stages; saving here stands in for the root s.
  const draft = await webMenu(
    before,
    env,
    async (prompt, hidden) => {
      lines.push(prompt);
      const answer = answers.shift();
      assert.ok(answer !== undefined, prompt);
      if (answer.startsWith("fake-") || answer === "-") assert.ok(hidden);
      return answer;
    },
    (line) => lines.push(line),
  );
  assert.deepEqual(answers, []);
  assert.deepEqual(readWeb(dir), before, "the menu wrote settings");
  const saved = !!draft && JSON.stringify(draft) !== JSON.stringify(before);
  if (draft) saveWeb(dir, draft);
  const output = lines.join("\n");
  assert.doesNotMatch(output, /fake-/);
  return { saved, output, settings: readWeb(dir) };
}

test("two shared slots support hidden keys, environment overrides and save", async (t) => {
  const { output, saved, settings } = await run(
    t,
    [
      "2",
      "1",
      "brave",
      "local",
      "1",
      "fake-context",
      "2",
      "context",
      "exa",
      "",
      "s",
    ],
    { EXA_API_KEY: "fake-env" },
  );
  assert.equal(saved, true);
  assert.doesNotMatch(output, /^q - /m);
  assert.deepEqual(settings, {
    search: ["context", "exa"],
    extract: ["context", "exa"],
    keys: { context: "fake-context" },
  });
  assert.match(
    output,
    /1 - Primary provider +None\n2 - Fallback provider +None/,
  );
  assert.doesNotMatch(output, /Brave|Local|3 - .*provider/);
  assert.match(output, /primary provider first/);
  assert.match(output, /Exa .*key available/);
  assert.match(output, /CONTEXT_DEV_API_KEY.*precedence/);
  assert.match(output, /API key.*hidden/);
});

test("split and long chains survive Enter, save, and back until an explicit replacement", async (t) => {
  const initial = {
    search: ["brave", "exa", "context"],
    extract: ["local", "exa"],
    keys: { exa: "fake-old" },
  } as const;
  for (const answers of [
    ["1", "", "s"],
    ["1", "context", "fake-temporary", "b"],
    ["2", "s"],
  ]) {
    const { saved, settings, output } = await run(t, answers, {}, initial);
    assert.deepEqual(settings, initial);
    assert.equal(saved, false);
    assert.match(output, /Brave.*Exa.*Context/);
    assert.match(output, /Local.*Exa/);
  }
  const { settings } = await run(
    t,
    ["1", "exa", "", "2", "b", "s"],
    {},
    initial,
  );
  assert.deepEqual(settings, {
    search: ["exa"],
    extract: ["exa"],
    keys: initial.keys,
  });
});

test("Enter keeps a key and minus removes it without disabling the provider", async (t) => {
  const initial = {
    search: ["context"],
    extract: ["context"],
    keys: { context: "fake-old" },
  } as const;
  assert.equal(
    (await run(t, ["1", "context", "", "s"], {}, initial)).saved,
    false,
  );
  const removed = await run(t, ["1", "context", "-", "s"], {}, initial);
  assert.deepEqual(removed.settings, { ...initial, keys: {} });
  assert.match(removed.output, /no key/i);
});

test("unreadable file overrides environment, cancel discards edits", async (t) => {
  const { output, settings } = await run(t, ["1", "context", "", "b"], {
    CONTEXT_DEV_API_KEY: "fake-env",
    CONTEXT_DEV_API_KEY_FILE: "",
  });
  assert.match(output, /CONTEXT_DEV_API_KEY_FILE/);
  assert.doesNotMatch(output, /Context .*key available/);
  assert.deepEqual(settings, { search: [], extract: [], keys: {} });
});

test("s stages a copy without writing, and a reopened draft keeps it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fio-stage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const initial = readWeb(dir);
  const answers = ["1", "1", "fake-context", "s"];
  const ask = async () => {
    const input = answers.shift();
    assert.ok(input);
    return input;
  };
  const draft = await webMenu(initial, {}, ask, () => {});
  assert.deepEqual(draft?.extract, ["context"]);
  assert.deepEqual(initial, { search: [], extract: [], keys: {} });
  assert.ok(!existsSync(join(dir, "web.json")));
  answers.push("b");
  assert.equal(await webMenu(draft!, {}, ask, () => {}), undefined);
  assert.deepEqual(draft?.keys, { context: "fake-context" });
});

test("legacy keys do not add a third menu option", async (t) => {
  const initial = {
    search: ["context", "exa", "brave"],
    extract: [],
    keys: { brave: "fake-old" },
  } as const;
  const { settings, output } = await run(t, ["s"], {}, initial);
  assert.deepEqual(settings, initial);
  assert.doesNotMatch(output, /k - Saved keys/);
});
