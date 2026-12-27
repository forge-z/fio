import { Workbook } from "./workbook.js";
import { crc32, inflateRawSync } from "node:zlib";
export const cap = 8 * 1024 * 1024;
// Conservative OPC subset. No extraction or path resolution. Bound decompression
// by actual output as well as advertised sizes before handing data to OfficeCLI.
export function inspect(bytes: Buffer, format: "xlsx" | "docx" | "pptx") {
  const end = bytes.length - 22;
  function requirePart(ok: unknown) {
    if (!ok) throw Error("Unsupported Office package");
  }
  requirePart(
    end >= 0 &&
      bytes.length <= cap &&
      bytes.readUInt32LE(end) === 0x06054b50 &&
      bytes.readUInt16LE(end + 20) === 0 &&
      bytes.readUInt32LE(end + 4) === 0,
  );
  const count = bytes.readUInt16LE(end + 10),
    start = bytes.readUInt32LE(end + 16);
  requirePart(
    count <= 1500 &&
      count === bytes.readUInt16LE(end + 8) &&
      start + bytes.readUInt32LE(end + 12) === end,
  );
  const names = new Set<string>(),
    workbook = new Workbook();
  let at = start,
    left = 32 * 1024 * 1024;
  for (let i = 0; i < count; i++) {
    requirePart(bytes.readUInt32LE(at) === 0x02014b50);
    const size = bytes.readUInt32LE(at + 24),
      packed = bytes.readUInt32LE(at + 20),
      n = bytes.readUInt16LE(at + 28),
      local = bytes.readUInt32LE(at + 42),
      flags = bytes.readUInt16LE(at + 8),
      method = bytes.readUInt16LE(at + 10);
    const name = bytes.toString("utf8", at + 46, at + 46 + n);
    requirePart(
      name.length <= 240 &&
        /^[a-zA-Z0-9_./\[\] -]+$/.test(name) &&
        !name.startsWith("/") &&
        !name.includes("..") &&
        !names.has(name.toLowerCase()),
    );
    names.add(name.toLowerCase());
    requirePart(
      !/(?:vbaProject|activeX|embeddings|externalLinks|_xmlsignatures|customUI|connections\.xml|\.bin$)/i.test(
        name,
      ),
    );
    requirePart(
      (flags & ~0x80e) === 0 &&
        (method === 0 || method === 8) &&
        size <= left &&
        local + 30 <= start &&
        bytes.readUInt32LE(local) === 0x04034b50 &&
        bytes.readUInt16LE(local + 6) === flags &&
        bytes.readUInt16LE(local + 8) === method &&
        bytes.readUInt16LE(local + 26) === n &&
        bytes.toString("utf8", local + 30, local + 30 + n) === name,
    );
    left -= size;
    const first = local + 30 + n + bytes.readUInt16LE(local + 28);
    requirePart(first + packed <= start);
    const raw = bytes.subarray(first, first + packed),
      data =
        method === 0
          ? raw
          : inflateRawSync(raw, { maxOutputLength: Math.max(1, size) });
    requirePart(
      data.length === size && crc32(data) === bytes.readUInt32LE(at + 16),
    );
    if (/\.(?:xml|rels)$/i.test(name)) {
      const xml = new TextDecoder("utf-8", { fatal: true }).decode(data);
      requirePart(
        !/\0|<!DOCTYPE|<!ENTITY|macroEnabled|TargetMode\s*=\s*["']External/i.test(
          xml,
        ),
      );
      if (format === "xlsx") workbook.scan(name, xml);
    }
    at += 46 + n + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
  }
  const main = {
    xlsx: "xl/workbook.xml",
    docx: "word/document.xml",
    pptx: "ppt/presentation.xml",
  }[format];
  requirePart(
    at === end &&
      names.has(main) &&
      names.has("[content_types].xml") &&
      names.has("_rels/.rels"),
  );
  for (const part of workbook.links.values())
    requirePart(workbook.protectedCells.has(part));
  const { missing, formulas, merges } = workbook;
  return {
    workbook,
    missing,
    formulas: formulas.sort(),
    merges: merges.sort(),
    names,
  };
}
