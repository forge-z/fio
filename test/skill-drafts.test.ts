import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Readable } from "node:stream";
import { draftCommand } from "../src/skills/draft-cli.js";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { skillIndex, skillsRoot } from "../src/skills.js";
import { withLibrary } from "../src/skills/draft-library.js";
import {
  draftDiff,
  draftFrom,
  duplicates,
  suggest,
  testTriggers,
} from "../src/skills/draft.js";
import { withDir } from "./helpers.js";

const draft = {
  name: "review-batch",
  description: 'Review: "batch" # notes',
  triggers: ["Review batch", "inspect lot"],
  body: "List changes.\nFlag missing items.\n",
};

function fixture(dir: string, cwd?: string) {
  const file = join(dir, "fixture.yaml");
  writeFileSync(
    file,
    stringify({
      bots: ["writer", "reader"].map((name) => ({
        name,
        channel: { type: "console" },
        agent: {
          command: "not-invoked",
          cwd: name === "reader" ? cwd : undefined,
        },
      })),
    }),
  );
  return file;
}

test("suggestions require repetition across distinct examples and never supply steps", () => {
  assert.throws(
    () => suggest("review batch review batch\nREVIEW BATCH, REVIEW BATCH!"),
    /distinct/,
  );
  assert.throws(() => suggest("review this\nreview that"), /distinct/);
  assert.deepEqual(suggest("Review bátch alpha\nPlease REVIEW: batch beta"), {
    name: draft.name,
    description: "Use when asked to review batch.",
    triggers: ["review batch"],
    body: "",
  });
  assert.equal(
    suggest("a b c d e f g\na b c d e f h").triggers[0],
    "a b c d e",
  );
  assert.throws(
    () => draftFrom(suggest("review batch one\nreview batch two")),
    /body/,
  );
});

test("trigger tests use contiguous words and report other matches; overlap warnings do not compare a draft to itself", () => {
  const other = {
    ...draft,
    name: "audit",
    triggers: ["review-batch"],
    description: "Review batch notes",
    body: "list changes flag missing items",
  };
  const all = [draft, other];
  assert.deepEqual(duplicates(draft, all), [
    {
      name: "audit",
      reasons: ["same description", "same steps", "shared trigger"],
    },
  ]);
  assert.deepEqual(
    testTriggers(
      "+ réview,batch!\n- review batches\n- review this batch\n- Inspect lot",
      draft.name,
      all,
    ),
    [
      { test: 1, pass: true, matches: [draft.name, other.name] },
      { test: 2, pass: true, matches: [] },
      { test: 3, pass: true, matches: [] },
      { test: 4, pass: false, matches: [draft.name] },
    ],
  );
  assert.throws(
    () => testTriggers("review batch", draft.name, all),
    /Start each/,
  );
  assert.equal(
    draftDiff(draft, {
      ...draft,
      triggers: ["Review batch"],
      body: "List changes.\nAdd totals.\n",
    }),
    "triggers line 2\n- inspect lot\nbody line 2\n- Flag missing items.\n+ Add totals.",
  );
});

test("draft validation rejects unexpected fields, controls, broken Unicode and oversized fields", () => {
  for (const change of [
    { name: "../other" },
    { revision: 1 },
    { extra: "x" },
    { description: "x\n---" },
    { description: "x".repeat(401) },
    { body: "\u001b[2J" },
    { body: "a\u202e" },
    { body: "a\udfff" },
    { body: "a".repeat(6001) },
    { triggers: "x" },
    { triggers: ["!?"] },
    { triggers: Array(21).fill("x") },
    { triggers: ["x".repeat(500), "y"] },
  ])
    assert.throws(() => draftFrom({ ...draft, ...change }));
});

test("compiled CLI keeps drafts separate from prompts and bots; export pins the reviewed revision", () =>
  withDir("fio-skill-drafts-", async (dir) => {
    const file = fixture(dir);
    const data = join(dir, "private");
    const skill = join(skillsRoot(data), draft.name);
    mkdirSync(skill, { recursive: true, mode: 0o700 });
    const installed =
      "---\nname: review-batch\ndescription: Existing\n---\nExisting steps.\n";
    writeFileSync(join(skill, "SKILL.md"), installed);
    const main = fileURLToPath(new URL("../dist/main.js", import.meta.url));
    const env = { FIO_CONFIG: file, FIO_DATA_DIR: "private" };
    const cli = async (args: string[], input = "") => {
      const result = await draftCommand(
        args,
        Readable.from([Buffer.from(input)]),
        env,
      );
      assert.ok(!result.failed);
      return result.output;
    };
    const run = (args: string[], input = "") =>
      cli(["--bot", "writer", ...args], input);
    assert.match(await cli(["--help"]), /suggest/);
    const template = parse(
      await cli(["suggest"], "Review batch alpha\nReview batch beta"),
    );
    assert.equal(template.name, draft.name);
    assert.equal(template.body, "");
    assert.equal(
      parse(await run(["check"], stringify(draft))).changes,
      "New draft",
    );
    await assert.rejects(cli(["list"]), /--bot/);
    await assert.rejects(cli(["--bot", "other", "list"]), /configured bot/);
    await assert.rejects(run(["list", "--bot", "reader"]), /Usage/);
    for (const invalid of [
      "name: [private-marker",
      "name: &x private-marker\ndescription: *x\ntriggers: [example]\nbody: example",
      "private-marker".repeat(5000),
    ]) {
      await assert.rejects(run(["save"], invalid), (error) => {
        assert.doesNotMatch(String(error), /private-marker/);
        return true;
      });
    }
    const root = join(data, "skill-drafts");
    assert.ok(!existsSync(root));
    const compiled = (args: string[], input: string) =>
      spawnSync(
        process.execPath,
        [main, "skill-drafts", "--bot", "writer", ...args],
        { cwd: dir, input, encoding: "utf8", env },
      );
    const initial = compiled(["save"], stringify(draft));
    assert.equal(initial.status, 0, initial.stderr);
    assert.equal(parse(initial.stdout).revision, 1);
    assert.equal(statSync(root).mode & 0o777, 0o700);
    assert.equal(statSync(join(root, "writer.sqlite")).mode & 0o777, 0o600);
    assert.deepEqual(parse(await cli(["--bot", "reader", "list"])), []);
    await assert.rejects(
      cli(["--bot", "reader", "remove", draft.name, "--current", "1"]),
      /not found/,
    );
    assert.ok(!existsSync(join(root, "reader.sqlite")));
    assert.equal(parse(await run(["list", "ínspéct"]))[0].name, draft.name);
    const result = compiled(
      ["test", draft.name],
      "+ review batch alpha\n- inspect lot beta",
    );
    assert.equal(result.status, 1, result.stderr);
    assert.equal(parse(result.stdout)[1].pass, false);
    assert.doesNotMatch(result.stdout, /alpha|beta/);
    const saved = parse(await run(["show", draft.name]));
    assert.deepEqual(saved, { revision: 1, ...draft });
    const edit = stringify({ ...saved, body: "Revised steps.\n" });
    assert.match(parse(await run(["check"], edit)).changes, /\+ Revised steps/);
    assert.equal(parse(await run(["save"], edit)).revision, 2);
    await assert.rejects(run(["save"], edit), /Stale/);
    assert.match(
      await run(["diff", draft.name, "1"]),
      /- List changes\.\n- Flag missing items\.\n\+ Revised steps\./,
    );
    const review = await run(["export", draft.name, "1"]);
    assert.equal(
      review,
      `---\nname: "review-batch"\ndescription: ${JSON.stringify(draft.description)}\ndisable-model-invocation: true\n---\n\n${draft.body}\n`,
    );
    assert.equal(
      parse(await run(["restore", draft.name, "1", "--current", "2"])).revision,
      3,
    );
    assert.equal(parse(await run(["history", draft.name]))[0].restoredFrom, 1);
    await assert.rejects(run(["remove", draft.name]), /Usage/);
    await assert.rejects(
      run(["remove", draft.name, "--current", "2"]),
      /Stale/,
    );
    await run(["remove", draft.name, "--current", "3"]);
    await assert.rejects(run(["show", draft.name, "1"]), /not found/);
    assert.ok(!existsSync(join(data, "fio.sqlite")));
    assert.equal(readFileSync(join(skill, "SKILL.md"), "utf8"), installed);
    assert.deepEqual(
      skillIndex({
        root: skillsRoot(data),
        enabled: true,
        catalog: [draft.name],
      }),
      [{ name: draft.name, description: "Existing" }],
    );
  }));

test("bounded histories, stale guards and transaction rollback", () =>
  withDir("fio-draft-versions-", async (dir) => {
    const file = fixture(dir);
    withLibrary(
      file,
      "writer",
      "create",
      (lib) => {
        lib.save(draft);
        assert.throws(() => lib.save(draft), /Name taken/);
        assert.throws(() => lib.save(draft, 1), /No changes/);
        for (let i = 1; i <= 20; i++)
          lib.save({ ...draft, body: `Step ${i}` }, i);
        assert.equal(lib.history(draft.name).length, 20);
        assert.throws(() => lib.get(draft.name, 1), /not found/);
        assert.throws(() => lib.save(lib.get(draft.name, 2), 20, 2), /Stale/);
        lib.remove(draft.name, 21);
        assert.equal(lib.save(draft).revision, 22);
        assert.throws(() => lib.remove(draft.name, 1), /Stale/);
        for (let i = 1; i < 30; i++) lib.save({ ...draft, name: `entry-${i}` });
        assert.throws(
          () => lib.save({ ...draft, name: "overflow" }),
          /Library full/,
        );
      },
      {},
    );
    assert.throws(
      () =>
        withLibrary(
          file,
          "writer",
          "update",
          (lib) => {
            lib.remove(draft.name, 22);
            throw new Error("abort");
          },
          {},
        ),
      /abort/,
    );
    withLibrary(
      file,
      "writer",
      "read",
      (lib) => assert.equal(lib.get(draft.name).revision, 22),
      {},
    );
  }));

test("refuse another bot's workspace, links and exposed storage", () =>
  withDir("fio-draft-privacy-", async (dir) => {
    const root = join(dir, "data", "skill-drafts");
    const file = fixture(dir, root);
    const save = () =>
      withLibrary(file, "writer", "create", (lib) => lib.save(draft), {});
    assert.throws(save, /separate/);
    fixture(dir);
    mkdirSync(join(dir, "data"), { mode: 0o700 });
    symlinkSync(dir, root);
    assert.throws(save, /separate/);
    unlinkSync(root);
    mkdirSync(root, { mode: 0o700 });
    const db = join(root, "writer.sqlite");
    symlinkSync(file, db);
    assert.throws(save, /owner-only/);
    unlinkSync(db);
    linkSync(file, db);
    assert.throws(save, /owner-only/);
    unlinkSync(db);
    symlinkSync(file, db + "-journal");
    assert.throws(save, /owner-only/);
    unlinkSync(db + "-journal");
    chmodSync(root, 0o755);
    assert.throws(save, /owner-only/);
    assert.ok(!existsSync(db));
  }));
