import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/office/engine.js";
import { plan } from "../src/office/document.js";
import { inspect } from "../src/office/archive.js";
test("reject active input, formula injection, invalid ranges and duplicate edits", () => {
  const edit = (target: string, value: string) =>
    plan({
      action: "edit",
      file: "test.xlsx",
      format: "xlsx",
      changes: [{ target, value }],
    });
  for (const target of [
    "/Sheet/A0",
    "/Sheet/A1:A3",
    "/Sheet/XFE1",
    "/Sheet/A1048577",
    "../A1",
  ])
    assert.throws(() => edit(target, "OK"));
  for (const value of ["=2+2", "+cmd", "@link", "-abs", " x", "x\ny"])
    assert.throws(() => edit("/Sheet/A1", value));
  assert.equal(edit("/Sheet/A1", "-3")[0].props.type, "number");
  assert.throws(() =>
    plan({
      action: "edit",
      file: "a.xlsx",
      format: "xlsx",
      changes: [
        { target: "/Sheet/A1", value: "1" },
        { target: "/sheet/A1", value: "2" },
      ],
    }),
  );
  assert.throws(() => inspect(Buffer.from("broken"), "docx"));
  assert.throws(() => check(Buffer.from("wrong binary")));
});
test("compiled office refuses missing binary without installing anything", () => {
  const result = spawnSync(
    process.execPath,
    ["dist/main.js", "office", "status"],
    { env: {}, encoding: "utf8" },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /FIO_OFFICE_BINARY/);
});
const local = process.env.FIO_TEST_OFFICE;
for (const format of ["xlsx", "docx", "pptx"] as const)
  test(
    `local validated ${format} copies, stale revision and exclusive output`,
    { skip: !local },
    (t) => {
      const dir = mkdtempSync(join(tmpdir(), "office-test-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const file = join(dir, "input." + format),
        out = join(dir, "copy." + format);
      const run = (args: string[], input = "", ok = true) => {
        const result = spawnSync(
          process.execPath,
          ["dist/main.js", "office", ...args],
          { encoding: "utf8", input, env: { FIO_OFFICE_BINARY: local } },
        );
        assert.equal(result.status, ok ? 0 : 1, result.stderr);
        return ok ? JSON.parse(result.stdout) : null;
      };
      const changes = JSON.stringify([
        {
          value: "Example",
          ...(format === "xlsx" ? { target: "/Sheet1/A1" } : {}),
        },
      ]);
      const { revision } = run(["create", file], changes);
      const source = readFileSync(file);
      assert.equal(run(["inspect", file, "text"]).revision, revision);
      run(["create", file], changes, false);
      const target = {
        docx: "/body/p[1]/r[1]",
        pptx: "/slide[1]/shape[1]",
        xlsx: "/Sheet1/A1",
      }[format];
      const edit = JSON.stringify([{ target, value: "Updated" }]);
      run(["edit", file, "old", out], edit, false);
      run(["edit", file, revision, out], edit);
      assert.match(run(["inspect", out, "text"]).content, /Updated/);
      assert.deepEqual(readFileSync(file), source);
    },
  );
