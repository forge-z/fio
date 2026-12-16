import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import {
  cleanupFiles,
  ensureScope,
  fileScope,
  readFileForSend,
  saveDownload,
} from "../src/files/workspace.js";

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(process.cwd(), "files-unit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scope = fileScope(root, "bot", "-42", 1);
  ensureScope(scope);
  return { root, scope };
}

test("send reads ordinary scoped files and rejects escapes, links, secrets and oversized files", (t) => {
  const { root, scope } = fixture(t);
  const bytes = Buffer.from("ok");
  const path = join(scope, "a.zip");
  writeFileSync(path, bytes);
  for (const name of [path, "a.zip"])
    assert.deepEqual(readFileForSend(scope, name), {
      bytes,
      filename: "a.zip",
    });
  for (const other of [
    fileScope(root, "bot", "-42"),
    fileScope(root, "bot", "43", 1),
    fileScope(root, "other", "-42", 1),
  ]) {
    ensureScope(other);
    writeFileSync(join(other, "x"), bytes);
    assert.throws(() => readFileForSend(scope, join(other, "x")));
  }
  for (const name of [
    ".env",
    "credentials.json",
    "id_ed25519",
    "key.pem",
    "token.txt",
    "botToken.json",
    "service-account.json",
  ]) {
    writeFileSync(join(scope, name), bytes);
    assert.throws(() => readFileForSend(scope, name));
  }
  symlinkSync(path, join(scope, "link"));
  symlinkSync(scope, join(scope, "dir"));
  for (const name of ["link", "dir/a.zip", "dir/../a.zip", "..", "."])
    assert.throws(() => readFileForSend(scope, name));
  truncateSync(path, 50 * 1024 * 1024 + 1);
  assert.throws(() => readFileForSend(scope, path));
  truncateSync(path, 1);
  linkSync(path, join(root, "alias"));
  assert.throws(() => readFileForSend(scope, path));
  assert.throws(() => ensureScope(join(scope, "dir", "new")));
});

test("downloads are unique and retention respects ownership, links and bot boundaries", (t) => {
  const { scope, root } = fixture(t);
  const save = (dir: string) =>
    saveDownload(dir, "../../unsafe.pdf", Buffer.from("ok"));
  const first = save(scope);
  const second = save(scope);
  assert.notEqual(first, second);
  assert.ok(!relative(scope, first).startsWith(".."));
  assert.equal(readFileForSend(scope, first).bytes.toString(), "ok");
  const empty = saveDownload(scope, "empty.pdf", Buffer.alloc(0));
  const replaced = save(scope);
  rmSync(replaced);
  writeFileSync(replaced, "new");
  const edited = save(scope);
  writeFileSync(edited, "no");
  const linked = save(scope);
  linkSync(linked, join(root, "alias"));
  const other = save(fileScope(root, "other", "-42", 1));
  const kept = join(scope, "keep.pdf");
  writeFileSync(kept, "keep");
  rmSync(second);
  symlinkSync(kept, second);
  mkdirSync(join(scope, "custom"));
  cleanupFiles(root, "bot");
  assert.ok(existsSync(first));
  cleanupFiles(root, "bot", Date.now() + 86401000);
  assert.ok(!existsSync(first));
  assert.ok(!existsSync(empty));
  for (const path of [other, kept, second, replaced])
    assert.ok(existsSync(path));
  assert.equal(readFileForSend(scope, edited).bytes.toString(), "no");
  assert.ok(existsSync(linked));
});

test("obvious key material and renamed credential downloads cannot be shared", (t) => {
  const { scope } = fixture(t);
  for (const name of [
    "config.env",
    "fio.sqlite",
    "oauth.json",
    "backup.p12",
    "client_secret.json",
    ".env",
  ]) {
    const path = saveDownload(scope, name, Buffer.from("data"));
    assert.throws(() => readFileForSend(scope, path));
  }
  for (const value of [
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    "BOT_TOKEN=example",
    "123456789:" + "a".repeat(35),
  ]) {
    writeFileSync(join(scope, "report.txt"), value);
    assert.throws(() => readFileForSend(scope, "report.txt"));
  }
});
