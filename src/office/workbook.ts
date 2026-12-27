// Small, conservative SpreadsheetML subset. OfficeCLI still validates the package.
function requireXml(ok: unknown): asserts ok {
  if (!ok) throw Error("Unsupported worksheet structure");
}
const prefix = /^[\w.-]+:/;
function attributes(raw: string) {
  requireXml(raw.length <= 8192);
  const result = new Map<string, string>();
  const next = /\s+([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
  let i = 0;
  while (i < raw.length) {
    const match = next.exec(raw);
    if (!match) {
      requireXml(/^\s*\/?$/.test(raw.slice(i)));
      break;
    }
    const key = match[1]!;
    requireXml(!result.has(key));
    result.set(key, (match[2] ?? match[3])!);
    i = next.lastIndex;
  }
  return result;
}
function point(ref: string) {
  const cell = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})$/.exec(ref);
  requireXml(cell);
  const col = [...cell[1]!].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
  return { col, row: Number(cell[2]) };
}
function range(ref: string) {
  const parts = ref.split(":");
  requireXml(parts.length <= 2);
  const start = point(parts[0]!),
    end = point(parts[1] ?? parts[0]!);
  requireXml(start.col <= end.col && start.row <= end.row);
  return { start, end };
}
export class Workbook {
  formulas: string[] = [];
  merges: string[] = [];
  missing = 0;
  cells = 0;
  sheets: [string, string][] = [];
  links = new Map<string, string>();
  protectedCells = new Map<string, ReturnType<typeof range>[]>();
  definitions: string[] = [];

  scan(name: string, xml: string) {
    const key = name.toLowerCase();
    if (key === "xl/_rels/workbook.xml.rels") {
      for (const m of xml.matchAll(
        /<(?:[\w.-]+:)?Relationship(?=[\s/>])([^<>]*)>/g,
      )) {
        const attrs = attributes(m[1]!);
        if (!attrs.get("Type")?.endsWith("/worksheet")) continue;
        const id = attrs.get("Id"),
          to = attrs.get("Target");
        requireXml(id && to && !this.links.has(id) && this.links.size < 1500);
        this.links.set(id, to.startsWith("/") ? to.slice(1) : "xl/" + to);
      }
    } else if (key === "xl/workbook.xml") {
      for (const m of xml.matchAll(/<(?:[\w.-]+:)?sheet(?=[\s/>])([^<>]*)>/g)) {
        const attrs = attributes(m[1]!);
        const title = attrs.get("name"),
          id = [...attrs].find(([k]) => k.replace(prefix, "") === "id")?.[1];
        requireXml(title && id && this.sheets.length < 1500);
        this.sheets.push([title, id]);
      }
      for (const m of xml.matchAll(
        /<(?:[\w.-]+:)?definedName(?=[\s/>])([^<>]*)>([^<]*)/g,
      )) {
        requireXml(this.definitions.length < 25000);
        this.definitions.push(
          JSON.stringify([[...attributes(m[1]!)].sort(), m[2]]),
        );
      }
    } else if (/<(?:[\w.-]+:)?worksheet(?=[\s/>])/.test(xml)) {
      requireXml(!/<!/.test(xml));
      const ranges: ReturnType<typeof range>[] = [];
      this.protectedCells.set(name, ranges);
      let open: { at: number; ref: string } | undefined;
      for (const token of xml.matchAll(
        /<(\/?)(?:[\w.-]+:)?c(?=[\s/>])([^<>]*)>/g,
      )) {
        if (!token[1]) {
          requireXml(!open && ++this.cells <= 150000);
          if (!token[2]!.endsWith("/"))
            open = {
              at: token.index + token[0].length,
              ref: attributes(token[2]!).get("r") ?? "",
            };
          continue;
        }
        requireXml(open);
        const body = xml.slice(open.at, token.index),
          ref = open.ref;
        open = undefined;
        const f = /<(?:[\w.-]+:)?f(?=[\s/>])([^<>]*)>/.exec(body);
        if (!f) continue;
        requireXml(ref && this.formulas.length < 25000);
        const rest = body.slice(f.index + f[0].length);
        const text = f[1]!.endsWith("/")
          ? ""
          : /^([^<]*)<\/(?:[\w.-]+:)?f\s*>/.exec(rest)?.[1];
        requireXml(
          text !== undefined && !/<(?:[\w.-]+:)?f(?=[\s/>])/.test(rest),
        );
        const attrs = attributes(f[1]!);
        ranges.push(range(ref));
        if (attrs.has("ref")) ranges.push(range(attrs.get("ref")!));
        // Include the entire attribute set, even on empty shared followers.
        this.formulas.push(
          JSON.stringify([name, ref, [...attrs].sort(), text]),
        );
        const cache = /<(?:[\w.-]+:)?v\s*>([^<]*)</.exec(body);
        if (!cache?.[1]?.trim()) this.missing++;
      }
      requireXml(!open);
      for (const m of xml.matchAll(
        /<(?:[\w.-]+:)?mergeCell(?=[\s/>])([^<>]*)>/g,
      )) {
        const ref = attributes(m[1]!).get("ref");
        requireXml(ref && this.merges.length < 25000);
        this.merges.push(name + ":" + ref);
      }
    }
  }
  structure() {
    return [
      this.sheets.map(([title, id]) => [title, this.links.get(id)]),
      this.definitions.sort(),
    ];
  }
  editable(target: string) {
    const [, title, ref] = target.split("/");
    const matches = this.sheets.filter(
      ([name]) => name.toLowerCase() === title!.toLowerCase(),
    );
    requireXml(matches.length === 1);
    const ranges = this.protectedCells.get(this.links.get(matches[0]![1])!);
    requireXml(ranges);
    const { col, row } = point(ref!);
    if (
      ranges.some(
        ({ start, end }) =>
          col >= start.col &&
          col <= end.col &&
          row >= start.row &&
          row <= end.row,
      )
    )
      throw Error("Formula cell");
  }
}
