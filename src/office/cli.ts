import { hash } from "node:crypto";
import { open } from "node:fs/promises";
import { basename, extname, isAbsolute } from "node:path";
import { cap } from "./archive.js";
import { executable, readRegular } from "./engine.js";
import type { Request } from "./contract.js";
import { processDocument } from "./document.js";
const help = `fio office status | inspect INPUT [text|outline] | create NEW | edit INPUT REVISION NEW
Pipe a JSON array of changes on stdin for create/edit. See docs/office.md.`;
async function changes() {
  if (process.stdin.isTTY) throw Error();
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 65536) throw Error();
    chunks.push(chunk);
  }
  const value = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
  );
  if (
    !Array.isArray(value) ||
    !value.every(
      (x) =>
        x &&
        typeof x.value === "string" &&
        (x.target === undefined ||
          (typeof x.target === "string" && x.target.length <= 80)) &&
        Object.keys(x).every((k) => ["target", "value"].includes(k)),
    )
  )
    throw Error();
  return value;
}
export async function office(args: string[]) {
  if (args.length === 1 && args[0] === "--help") return console.log(help);
  if (!isAbsolute(executable))
    throw Error("Set FIO_OFFICE_BINARY to the verified local executable.");
  const [action, path, revision, out] = args;
  if (!(
    (action === "create" && args.length === 2) ||
    (action === "edit" && args.length === 4) ||
    (action === "inspect" &&
      (args.length === 2 ||
        (args.length === 3 && ["text", "outline"].includes(revision)))) ||
    (action === "status" && args.length === 1)
  ))
    throw Error(help);
  try {
    const format =
      action === "status" ? "docx" : extname(path).slice(1).toLowerCase();
    if (format !== "docx" && format !== "xlsx" && format !== "pptx")
      throw Error();
    const read = action === "inspect" || action === "edit";
    const input = read ? await readRegular(path, cap) : undefined;
    const fingerprint = input && hash("sha256", input);
    if (
      action === "edit" &&
      (revision !== fingerprint || extname(out).toLowerCase() !== "." + format)
    )
      throw Error();
    const req: Request = {
      action,
      format,
      file: read ? basename(path) : undefined,
      view: action === "inspect" && revision === "text" ? "text" : "outline",
      changes:
        action === "create" || action === "edit" ? await changes() : undefined,
    };
    const { output, ...result } = await processDocument(req, input);
    if (read && !(await readRegular(path, cap)).equals(input!)) throw Error();
    if (output) {
      const handle = await open(action === "edit" ? out : path, "wx", 0o600);
      try {
        await handle.writeFile(output);
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
    console.log(
      JSON.stringify({
        ...result,
        revision: output ? hash("sha256", output) : fingerprint,
      }),
    );
  } catch {
    throw Error(
      "Office request failed. Check the sandbox, package, source revision, changes and unused output path. Inspect any partial output before retrying.",
    );
  }
}
