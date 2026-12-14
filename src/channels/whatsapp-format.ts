import { markdownRuns } from "./telegram-format.js";
import { numberedList, splitText } from "./channel.js";

// A title is data, never Markdown. Make fence breaks and display controls
// reversible and visible instead of inserting invisible bytes in a command.
const unsafe =
  /```|[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;
function escapeChar(value: string) {
  return value.replace(
    /[\s\S]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}
export function whatsappApproval(
  title: string,
  labels: string[],
  code: string,
) {
  const encoded = title.replace(unsafe, (s) =>
    s === "\n" || s === "\t" ? s : escapeChar(s),
  );
  const block =
    encoded === title && title.trim()
      ? title
      : JSON.stringify(title).replace(unsafe, escapeChar);
  return numberedList(
    [
      "*Approval needed*",
      ...(encoded === title && title.trim() ? [] : ["Title (JSON escaped):"]),
      "```",
      block,
      "```",
    ].join("\n"),
    labels.map((label) =>
      label
        .replace(/\\/g, escapeChar)
        .replace(unsafe, escapeChar)
        .replace(/[*_~`]/g, escapeChar),
    ),
    `/approve ${code} <number>\n/stop to cancel`,
  );
}

// WhatsApp has no entity API. Keep escaped punctuation from becoming
// formatting again; leave identifiers and URLs intact.
function plain(text: string) {
  return text
    .replace(/(^|\s)`(?=[^`\s][^`\n]*(?<!\s)`(?![\p{L}\p{N}]))/gu, "$1`\u200b")
    .replace(/`(?=``)/g, "`\u200b");
}
/** Split runs while their meaning is still known. No second parse of
 * rendered WhatsApp text: identifiers, URLs and literal ticks are data. */
export function splitWhatsApp(source: string, limit: number, approval = false) {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  function append(value: string, open = "", close = "") {
    const room =
      limit -
      (quoted ? 2 : 0) -
      open.length -
      close.length -
      (open && current.length < limit / 4 ? current.length : 0);
    for (const chunk of splitText(value, room)) {
      const part = open + chunk + close;
      const quote = quoted && chunk !== "\n";
      const newLine = !current || current.endsWith("\n");
      // Keep neighboring run delimiters from forming a new fence.
      const separator =
        /^[`*_~]/.test(part) && current.endsWith(part[0]!) ? "\u200b" : "";
      if (
        current.length +
          separator.length +
          part.length +
          (quote && newLine ? 2 : 0) >
        limit
      ) {
        if (current.trim()) parts.push(current);
        current = "";
      }
      if (current) current += separator;
      if (quote && (!current || newLine)) current += "> ";
      current += part;
    }
  }
  if (approval) {
    // Only a relay-generated card can enter here. Its data cannot contain fences.
    const begin = source.indexOf("```\n"),
      end = source.lastIndexOf("\n```");
    if (begin < 0 || end <= begin + 4) return splitText(source, limit);
    append(source.slice(0, begin));
    append(source.slice(begin + 4, end), "```\n", "\n```");
    append(source.slice(end + 4));
  } else
    for (const run of markdownRuns(source, true)) {
      quoted = !!run.quoted && run.code !== "block";
      if (run.code) {
        if (run.code === "inline" && !run.text.includes("`"))
          append(run.text, "`", "`");
        else {
          // A literal fence cannot be nested. Keep the payload reversible
          // in one labeled JSON string instead of silently editing code.
          if (run.text.includes("```")) {
            append("Code (JSON escaped):\n");
            append(
              JSON.stringify(run.text).replace(unsafe, escapeChar),
              "```\n",
              "\n```",
            );
          } else append(run.text, "```\n", "\n```");
        }
        continue;
      }
      if (run.url === run.text) {
        styled(run.text);
        continue;
      }
      function styled(text: string) {
        const body = text.trim();
        if (!run.styles.length || !body) return append(text);
        const bold = run.styles.includes("bold") ? "*" : "",
          italic = run.styles.includes("italic") ? "_" : "";
        const start = text.indexOf(body);
        append(text.slice(0, start));
        append(body, bold + italic, italic + bold);
        append(text.slice(start + body.length));
      }
      // Escaped pairs and flattened link labels should copy without hidden bytes.
      const text = plain(run.text);
      let cursor = 0;
      for (const m of text.matchAll(
        /(?<![\p{L}\p{N}*_~])(?:\*+(?!\s)[^*`\n]+(?<!\s)\*+|_+(?!\s)[^_`\n]+(?<!\s)_+|~+(?!\s)[^~`\n]+(?<!\s)~+)(?:\.[\w-]+)*(?![\p{L}\p{N}])/gu,
      )) {
        styled(text.slice(cursor, m.index));
        append(m[0], "`", "`");
        cursor = m.index + m[0].length;
      }
      styled(text.slice(cursor));
      if (run.url && run.url !== run.text) append(" (" + run.url + ")");
    }
  if (current.trim()) parts.push(current);
  return parts.length ? parts : splitText(source, limit);
}
