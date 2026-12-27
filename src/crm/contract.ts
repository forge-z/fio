export const stages = ["Lead", "Qualified", "Proposal", "Won", "Lost"] as const;
export type Draft = {
  kind: "Company" | "Contact" | "Deal";
  name: string;
  company: string;
  contact: string;
  email: string;
  phone: string;
  stage: (typeof stages)[number];
  amount: string;
  due: string;
  next: string;
};
export type Entry = Draft & {
  id: string;
  history: { at: string; text: string }[];
};
export type Board = { revision: number; entries: Entry[] };
export type Command = {
  action: "get" | "save" | "delete" | "import";
  revision?: number;
  id?: string;
  draft?: Draft;
  note?: string;
  csv?: string;
};
export type Result = { board: Board; message: string };
