import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { cap, inspect } from "./archive.js";
import { executable, isolated, readRegular, version } from "./engine.js";
import type { Request } from "./contract.js";
export class InvalidDocument extends Error {}
export function plan({ action, format, changes, file }: Request) {
  const create = action === "create";
  if (
    create
      ? file !== undefined
      : !file ||
        !file.toLowerCase().endsWith("." + format) ||
        /[\\/\x00-\x1f]/.test(file)
  )
    throw Error("File");
  if (action === "inspect" && !changes) return [];
  if (!(action === "edit" || create) || !changes?.length || changes.length > 30)
    throw Error("Changes");
  const seen = new Set<string>();
  return changes.map(({ value, target }) => {
    if (
      value !== value.trim() ||
      !value.trim() ||
      value.length > 500 ||
      /[\x00-\x1f]/.test(value)
    )
      throw Error("Value");
    if (create && format !== "xlsx") {
      if (target !== undefined) throw Error("Target");
      return format === "docx"
        ? {
            command: "add",
            type: "paragraph",
            path: "/body",
            props: { text: value },
          }
        : { command: "add", type: "slide", path: "/", props: { title: value } };
    }
    if (!target || seen.has(target.toLowerCase())) throw Error("Target");
    seen.add(target.toLowerCase());
    if (format === "xlsx") {
      const m = /^\/([\p{L}\d_ -]{1,31})\/([A-Z]{1,3})([1-9]\d{0,6})$/u.exec(
        target,
      );
      if (
        !m ||
        Number(m[3]) > 1048576 ||
        (m[2]!.length === 3 && m[2]! > "XFD") ||
        (create && m[1] !== "Sheet1")
      )
        throw Error("Cell");
      const numeric =
        /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) &&
        value.replace(/\D/g, "").length <= 15;
      if (!numeric && /^[=+@-]/.test(value.trim())) throw Error("Formula");
      return {
        command: "set",
        path: target,
        props: { value, type: numeric ? "number" : "string" },
      };
    }
    const re =
      format === "docx"
        ? /^\/body\/p\[[1-9]\d{0,4}\]\/r\[[1-9]\d{0,4}\]$/
        : /^\/slide\[[1-9]\d{0,4}\]\/shape\[[1-9]\d{0,4}\]$/;
    if (!re.test(target)) throw Error("Target");
    return { command: "set", path: target, props: { text: value } };
  });
}
export async function processDocument(
  req: Request,
  input?: Buffer,
  signal?: AbortSignal,
  engine = executable,
) {
  const { format, action } = req;
  const ops = action === "status" ? [] : plan(req);
  const before = input ? inspect(input, format) : undefined;
  if ((action === "inspect" || action === "edit") !== !!input)
    throw Error("Input mismatch");
  if (format === "xlsx" && action === "edit")
    for (const op of ops) before!.workbook.editable(op.path);
  return isolated(
    engine,
    signal,
    async (
      work,
      run,
    ): Promise<{
      status: string;
      content?: string;
      warning?: string;
      output?: Buffer;
    }> => {
      if (action === "status") {
        if ((await run("--version")).trim() !== version) throw Error("Version");
        return { status: "OfficeCLI " + version + " ready" };
      }
      const file = "document." + format,
        path = join(work, file);
      async function validate() {
        let r;
        try {
          r = JSON.parse(await run("validate", file, "--json"));
        } catch {
          throw new InvalidDocument();
        }
        if (r.success !== true || r.data.count !== 0)
          throw new InvalidDocument();
      }
      if (input) {
        await writeFile(path, input, { flag: "wx" });
        await validate();
      } else await run("create", file);
      const warning = (n: number) =>
        format === "xlsx"
          ? `Detected ${n} formula cells without a cached result. Cached values may be stale. Recalculate in Excel before relying on totals.`
          : "Check layout in Office before distribution.";
      if (action === "inspect") {
        const raw = await run("view", file, req.view ?? "outline");
        return {
          status:
            raw.length > 12000 ? "Validated; preview truncated" : "Validated",
          content: raw.slice(0, 12000),
          warning: warning(before!.missing),
        };
      }
      await writeFile(join(work, "job.json"), JSON.stringify(ops), {
        flag: "wx",
      });
      const batch = JSON.parse(
        await run(
          "batch",
          file,
          "--input",
          "job.json",
          "--stop-on-error",
          "--json",
        ),
      );
      if (
        batch.success !== true ||
        batch.data.summary.succeeded !== ops.length ||
        batch.data.summary.failed !== 0
      )
        throw Error("Batch");
      await validate();
      const output = await readRegular(path, cap),
        after = inspect(output, format);
      if (before) {
        for (const key of before.names)
          if (!after.names.has(key)) throw Error("Lost part");
        if (
          JSON.stringify(before.workbook.structure()) !==
            JSON.stringify(after.workbook.structure()) ||
          JSON.stringify(before.formulas) !== JSON.stringify(after.formulas) ||
          JSON.stringify(before.merges) !== JSON.stringify(after.merges)
        )
          throw Error("Formula or merge changed");
      }
      return {
        status: "Validated copy",
        output,
        warning: warning(after.missing),
      };
    },
  );
}
