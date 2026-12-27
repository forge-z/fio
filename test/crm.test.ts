import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boardRequest } from "../src/crm/cli.js";
function fixture(t: import("node:test").TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "crm-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
test("compiled CLI: preview, exact apply and no replay across bots", (t) => {
  const dir = fixture(t);
  const config = join(dir, "fixture.yaml");
  writeFileSync(
    config,
    "bots: [{name: demo, teams: [sample], agent: {command: node}}, {name: other, teams: [sample], agent: {command: node}}]",
  );
  const call = (bot: string, action: string, input = "", confirm?: string) =>
    spawnSync(
      process.execPath,
      [
        "dist/main.js",
        "crm",
        action,
        "--bot",
        bot,
        "--config",
        config,
        ...(confirm ? ["--confirm", confirm] : []),
      ],
      { input, encoding: "utf8", env: { FIO_DATA_DIR: dir } },
    );
  const input = JSON.stringify({
    revision: 0,
    action: "save",
    draft: { kind: "Company", name: "Sample" },
  });
  const preview = call("demo", "preview", input);
  assert.equal(preview.status, 0, preview.stderr);
  const { confirm } = JSON.parse(preview.stdout);
  assert.equal(JSON.parse(call("demo", "show").stdout).revision, 0);
  assert.notEqual(call("other", "apply", input, confirm).status, 0);
  assert.notEqual(
    call("demo", "apply", input.replace("Sample", "New"), confirm).status,
    0,
  );
  assert.equal(call("demo", "apply", input, confirm).status, 0);
  assert.notEqual(call("demo", "apply", input, confirm).status, 0);
  assert.equal(
    JSON.parse(call("demo", "show").stdout).entries[0].name,
    "Sample",
  );
  assert.equal(JSON.parse(call("other", "show").stdout).revision, 0);
  assert.notEqual(call("absent", "show").status, 0);
});
test("pipeline, follow-up, stage history, linked deletion and validation", (t) => {
  const dir = fixture(t);
  const read = () => JSON.parse(boardRequest(dir, "demo", "show"));
  const run = (request: object) => {
    const data = JSON.stringify({ revision: read().revision, ...request });
    const { confirm } = JSON.parse(boardRequest(dir, "demo", "preview", data));
    boardRequest(dir, "demo", "apply", data, confirm);
    return read();
  };
  const save = (draft: object, id?: string) =>
    run({ action: "save", draft, id });
  const company = save({ kind: "Company", name: "Sample" }).entries[0].id;
  assert.throws(
    () => save({ kind: "Company", name: "SAMPLE" }),
    /already exists/,
  );
  const deal = {
    kind: "Deal",
    name: "Example",
    company,
    amount: "12.45",
    due: "2001-01-01",
    next: "Review",
  };
  for (const patch of [
    { stage: "OTHER" },
    { company: "unknown" },
    { amount: "1e3" },
    { due: "2029-02-29" },
    { stage: "Won" },
    { next: "" },
    { name: "\x1b[1m" },
    { extra: "unknown" },
  ])
    assert.throws(() => save({ ...deal, ...patch }));
  const b = save(deal);
  assert.equal(b.metrics.amount, 12.45);
  assert.equal(b.due[0], b.pipeline.Lead[0]);
  assert.throws(() => run({ action: "delete", id: company }), /linked/);
  const won = save({ stage: "Won", due: "", next: "" }, b.due[0]);
  assert.equal(won.metrics.won, 1);
  assert.match(won.entries[1].history[0].text, /Lead → Won/);
  assert.equal(won.revision, 3);
});
test("contact CSV: batch atomicity, formula defense, reject duplicate and malformed input", (t) => {
  const dir = fixture(t);
  const csv = "company,name,email,phone\nSample,=1,,+123";
  const preview = (s: string) =>
    boardRequest(
      dir,
      "demo",
      "preview",
      JSON.stringify({ action: "import", csv: s, revision: 0 }),
    );
  assert.throws(() => preview(csv + "\nOther,Two,,123"), /Duplicate/);
  assert.throws(() => preview(csv + "\nIncomplete"), /four fields/);
  assert.throws(() => preview(csv + "\nX,Y,bad,"), /email/);
  boardRequest(
    dir,
    "demo",
    "apply",
    JSON.stringify({ action: "import", csv, revision: 0 }),
    JSON.parse(preview(csv)).confirm,
  );
  assert.match(boardRequest(dir, "demo", "contacts"), /"'=1","","'\+123"/);
});
test("refuse symbolic link instead of CRM database", (t) => {
  const dir = fixture(t);
  mkdirSync(join(dir, "crm"), { mode: 0o700 });
  symlinkSync(join(dir, "other"), join(dir, "crm", "boards.sqlite"));
  assert.throws(() => boardRequest(dir, "demo", "show"), /Unsafe/);
});
