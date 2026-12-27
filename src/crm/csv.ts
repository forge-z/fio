export class Validation extends Error {}
export const headers = ["company", "name", "email", "phone"];
// Deliberately narrow dialect: one physical line per record, comma only.
function parse(line: string) {
  const cells: string[] = [];
  let value = "",
    quoted = false,
    closed = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch !== '"') value += ch;
      else if (line[i + 1] === '"') {
        value += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (ch === ",") {
      cells.push(value.trim());
      value = "";
      closed = false;
    } else if (closed)
      throw new Validation("Unexpected text after a quoted field.");
    else if (ch === '"') {
      if (value) throw new Validation("Invalid quote.");
      quoted = true;
    } else value += ch;
  }
  if (quoted) throw new Validation("Unclosed quote or multiline field.");
  cells.push(value.trim());
  if (cells.length !== 4) throw new Validation("Expected four columns.");
  return cells;
}
export function parseContacts(csv: string) {
  if (new TextEncoder().encode(csv).length > 65536)
    throw new Validation("CSV exceeds 64 KiB.");
  const lines = csv
    .replace(/^\uFEFF/, "")
    .replace(/\r?\n$/, "")
    .split(/\r?\n/);
  if (lines.length < 2 || lines.length > 101)
    throw new Validation("Include a header and 1–100 contacts.");
  if (parse(lines.shift()!).some((cell, i) => cell !== headers[i]))
    throw new Validation("Use the exact header: " + headers.join(","));
  return lines.map((line, i) => {
    try {
      const [company, name, email, phone] = parse(line);
      return {
        company: company!,
        name: name!,
        email: email!,
        phone: phone!.replace(/^'(?=\+)/, ""),
      };
    } catch {
      throw new Validation(
        `Invalid CSV at line ${i + 2}. Use four fields on one line.`,
      );
    }
  });
}
function cell(value: string) {
  // Quoting alone doesn't neutralize formulas in spreadsheet applications.
  const prefix = /^[\s\p{Cf}]*[=+@\-＝＋＠－]/u.test(value) ? "'" : "";
  return `"${prefix}${value.replaceAll('"', '""')}"`;
}
export function encode(rows: string[][]) {
  return rows.map((row) => row.map(cell).join(",")).join("\r\n") + "\r\n";
}
