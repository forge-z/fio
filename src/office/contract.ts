export type Request = {
  action: "status" | "inspect" | "edit" | "create";
  format: "docx" | "xlsx" | "pptx";
  file?: string;
  view?: "text" | "outline";
  changes?: { target?: string; value: string }[];
};
