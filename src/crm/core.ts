import type { Board, Command, Draft, Entry, Result } from "./contract.js";
import { encode, headers, parseContacts, Validation } from "./csv.js";
export function blank(kind: Draft["kind"]): Draft {
  return {
    kind,
    name: "",
    company: "",
    contact: "",
    email: "",
    phone: "",
    stage: "Lead",
    amount: "",
    due: "",
    next: "",
  };
}
export function draftOf(e: Entry): Draft {
  const { id, history, ...draft } = e;
  return draft;
}
export const closed = (d: Draft) => d.stage === "Won" || d.stage === "Lost";
const key = (v: string) =>
  v.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Validation(message);
}
function clean(v: string, max: number) {
  check(
    v.length <= max &&
      !/[\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(v),
    "Use shorter, single-line fields without control characters.",
  );
  return v.trim();
}
function normalize(input: Draft, others: Entry[]): Draft {
  const d = blank(input.kind);
  d.name = clean(input.name, 120);
  check(key(d.name), "Enter a name.");
  if (d.kind === "Company") {
    check(
      !others.some((e) => e.kind === "Company" && key(e.name) === key(d.name)),
      "A company with this name already exists.",
    );
    return d;
  }
  d.company = input.company;
  check(
    others.some((e) => e.kind === "Company" && e.id === d.company),
    "Choose a company.",
  );
  if (d.kind === "Contact") {
    d.email = clean(input.email, 160);
    d.phone = clean(input.phone, 40);
    check(
      !d.email || /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(d.email),
      "Check the email address.",
    );
    check(
      !d.phone || (/^\+?[0-9 ().-]+$/.test(d.phone) && /\d/.test(d.phone)),
      "Check the phone number.",
    );
    const digits = (v: string) => v.replace(/\D/g, "");
    for (const e of others.filter((e) => e.kind === "Contact")) {
      check(
        !d.email || key(e.email) !== key(d.email),
        "Duplicate contact email.",
      );
      check(
        !d.phone || digits(e.phone) !== digits(d.phone),
        "Duplicate contact phone.",
      );
      check(
        e.company !== d.company || key(e.name) !== key(d.name),
        "Duplicate contact name in this company.",
      );
    }
    return d;
  }
  d.contact = input.contact;
  check(
    !d.contact ||
      others.some(
        (e) =>
          e.kind === "Contact" && e.id === d.contact && e.company === d.company,
      ),
    "Choose a contact at this company.",
  );
  d.stage = input.stage;
  d.amount = input.amount.trim();
  check(
    !d.amount || /^(0|[1-9]\d{0,9})(\.\d{1,2})?$/.test(d.amount),
    "Use a non-negative amount with up to ten digits and two decimals.",
  );
  d.next = clean(input.next, 180);
  d.due = input.due;
  if (d.due) {
    const date = new Date(d.due + "T00:00:00Z");
    check(
      /^[1-9]\d{3}-\d\d-\d\d$/.test(d.due) &&
        Number.isFinite(+date) &&
        date.toISOString().slice(0, 10) === d.due,
      "Choose a valid date.",
    );
    check(d.next, "Describe the follow-up.");
  }
  check(
    !closed(d) || (!d.due && !d.next),
    "Clear the follow-up before closing this deal.",
  );
  check(
    !others.some(
      (e) =>
        e.kind === "Deal" &&
        e.company === d.company &&
        key(e.name) === key(d.name),
    ),
    "Duplicate deal name in this company.",
  );
  return d;
}
function save(
  entries: Entry[],
  draft: Draft,
  id: string | undefined,
  note: string,
  mint: () => string,
  at: string,
) {
  const old = entries.find((e) => e.id === id);
  check(id === undefined || old?.kind === draft.kind, "Record not found.");
  const d = normalize(
    draft,
    entries.filter((e) => e !== old),
  );
  if (old?.kind === "Contact" && old.company !== d.company)
    check(
      !entries.some((e) => e.contact === id),
      "Unlink this contact from deals before changing company.",
    );
  const event = old
    ? old.stage !== d.stage
      ? `${old.stage} → ${d.stage}`
      : old.due !== d.due || old.next !== d.next
        ? "Follow-up changed"
        : "Updated"
    : d.kind === "Deal"
      ? `Created · ${d.stage}`
      : "Created";
  const text = [
    event,
    d.next && `Next: ${d.next} ${d.due}`.trim(),
    clean(note, 600),
  ]
    .filter(Boolean)
    .join(" · ");
  const record = {
    ...d,
    id: old?.id ?? mint(),
    history: [{ at, text }, ...(old?.history ?? [])].slice(0, 40),
  };
  if (old) entries[entries.indexOf(old)] = record;
  else entries.push(record);
}
// Copy on write: a failed batch never publishes a partial company or contact.
export function change(
  current: Board,
  input: Command,
  mint: () => string,
  at: string,
): Result {
  if (input.action === "get") return { board: current, message: "" };
  try {
    check(
      input.revision === current.revision,
      "Board changed. Reload and review before saving.",
    );
    const entries = [...current.entries];
    switch (input.action) {
      case "save":
        check(input.draft, "Missing record.");
        save(entries, input.draft, input.id, input.note ?? "", mint, at);
        break;
      case "delete": {
        const index = entries.findIndex((e) => e.id === input.id);
        check(index >= 0, "Record not found.");
        check(
          !entries.some(
            (e) => e.company === input.id || e.contact === input.id,
          ),
          "Remove or reassign linked records first.",
        );
        entries.splice(index, 1);
        break;
      }
      case "import": {
        const rows = parseContacts(input.csv ?? "");
        for (const [i, row] of rows.entries()) {
          try {
            const company = entries.find(
              (e) => e.kind === "Company" && key(e.name) === key(row.company),
            );
            if (!company)
              save(
                entries,
                { ...blank("Company"), name: row.company },
                undefined,
                "CSV import",
                mint,
                at,
              );
            save(
              entries,
              {
                ...blank("Contact"),
                ...row,
                company: company?.id ?? entries.at(-1)!.id,
              },
              undefined,
              "CSV import",
              mint,
              at,
            );
          } catch (err) {
            if (err instanceof Validation)
              throw new Validation(`Line ${i + 2}: ${err.message}`);
            throw err;
          }
        }
        break;
      }
    }
    const board = { revision: current.revision + 1, entries };
    check(
      entries.length <= 500 &&
        new TextEncoder().encode(JSON.stringify(board)).length <= 524288,
      "Board full (500 records or 512 KiB). Remove a record first.",
    );
    return { board, message: "" };
  } catch (err) {
    if (err instanceof Validation)
      return { board: current, message: err.message };
    throw err;
  }
}
export function contactsCSV(entries: Entry[]) {
  const names = new Map(entries.map((e) => [e.id, e.name]));
  return encode([
    headers,
    ...entries
      .filter((e) => e.kind === "Contact")
      .map((e) => [names.get(e.company)!, e.name, e.email, e.phone]),
  ]);
}
export function metrics(entries: Entry[], today: string) {
  const deals = entries.filter((e) => e.kind === "Deal"),
    open = deals.filter((e) => !closed(e));
  const won = deals.filter((e) => e.stage === "Won").length;
  const cents = open.reduce(
    (total, d) => total + Math.round(Number(d.amount) * 100),
    0,
  );
  return {
    open: open.length,
    amount: cents / 100,
    won,
    decided: deals.length - open.length,
    due: open.filter((e) => e.due && e.due <= today).length,
  };
}
