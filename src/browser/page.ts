import { toUSVString } from "node:util";
import { Parser } from "htmlparser2";
import {
  getPublicPageOnce,
  type LocalGet,
  type LookupHost,
} from "../web/local.js";

const maxBytes = 1024 * 1024;
const maxChars = 48000;

export function destination(input: string) {
  const url = URL.parse(input);
  if (
    !url ||
    !/^https?:\/\/[^/]/i.test(input) ||
    /[\\?#\s\p{Cc}\p{Cf}]/u.test(input) ||
    input.split("/")[2].includes("@") ||
    url.username ||
    url.password ||
    url.port ||
    url.href.length > 2048
  )
    throw Error(
      "Use a public HTTP(S) URL without credentials, query or fragment.",
    );
  return url;
}

export async function loadPage(
  input: string,
  signal: AbortSignal,
  get?: LocalGet,
  lookup?: LookupHost,
) {
  const url = destination(input);
  const response = await getPublicPageOnce(url.href, signal, get, lookup);
  try {
    signal.throwIfAborted();
    const { status, headers, body } = response;
    const type = headers["content-type"]?.split(";")[0].trim().toLowerCase();
    if (
      status !== 200 ||
      (type !== "text/html" && type !== "application/xhtml+xml") ||
      (headers["content-encoding"] ?? "identity").toLowerCase() !==
        "identity" ||
      headers["content-disposition"] ||
      Number(headers["content-length"]) > maxBytes
    )
      throw Error("Expected public HTML without redirects");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let html = "",
      bytes = 0;
    for await (const part of body) {
      signal.throwIfAborted();
      bytes += part.byteLength;
      if (bytes > maxBytes) throw Error("Page too large");
      html += decoder.decode(part, { stream: true });
    }
    signal.throwIfAborted();
    return reader(url.origin, html + decoder.decode());
  } finally {
    response.close();
  }
}

type Kind = "heading" | "item" | "quote" | "row" | "paragraph";
type Block = { kind: Kind; text: string };
export type Page = {
  origin: string;
  title: string;
  blocks: Block[];
  truncated: boolean;
};
const omit = new Set(
  "script style noscript template iframe object embed svg math canvas audio video form input select button textarea nav footer aside".split(
    " ",
  ),
);
const boundaries = new Set(
  "h1 h2 h3 h4 h5 h6 p li div ul ol section main article header pre br blockquote table tr dl dt dd figure figcaption hr".split(
    " ",
  ),
);
const clean = (text: string) =>
  text
    .replace(/\s+/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .trim();

// Discard the DOM entirely. Neither the terminal nor Chromium gets site markup,
// attributes, styles, resource URLs, links, controls or script instructions.
export function reader(origin: string, html: string): Page {
  const page: Page = { origin, title: "", blocks: [], truncated: false };
  let depth = 0,
    skip = 0,
    elements = 0,
    remaining = maxChars;
  let inTitle = false,
    text = "",
    kind: Kind = "paragraph";
  function flush() {
    const value = clean(text);
    if (value && !page.truncated) {
      if (remaining && page.blocks.length < 1000) {
        const content = toUSVString(value.slice(0, remaining));
        page.blocks.push({ kind, text: content });
        remaining -= content.length;
        if (content.length < value.length) page.truncated = true;
      } else page.truncated = true;
    }
    text = "";
    kind = "paragraph";
  }
  new Parser({
    onopentag(name, attrs) {
      if (++depth > 128 || ++elements > 20000) throw Error("Page too complex");
      if (
        skip ||
        omit.has(name) ||
        Object.hasOwn(attrs, "hidden") ||
        attrs["aria-hidden"] === "true"
      ) {
        skip++;
        return;
      }
      if (name === "title") inTitle = true;
      if (boundaries.has(name)) flush();
      if (/^h[1-6]$/.test(name)) kind = "heading";
      if (name === "li") kind = "item";
      if (name === "blockquote") kind = "quote";
      if (name === "tr") kind = "row";
      if ((name === "td" || name === "th") && text.length) text += " | ";
    },
    ontext(data) {
      if (skip) return;
      if (inTitle) page.title += data;
      else text += data;
    },
    onclosetag(name) {
      depth--;
      if (skip) {
        skip--;
        return;
      }
      if (name === "title") inTitle = false;
      if (boundaries.has(name)) flush();
    },
  }).end(html);
  flush();
  if (!page.blocks.length) throw Error("No readable content");
  page.title = toUSVString(clean(page.title).slice(0, 240)) || origin;
  return page;
}

const prefix = {
  heading: "## ",
  item: "• ",
  quote: "> ",
  row: "",
  paragraph: "",
};
export function plainText(page: Page) {
  return [
    `Untrusted reader snapshot · ${page.origin}${page.truncated ? " · truncated" : ""}`,
    page.title,
    "",
    ...page.blocks.map(({ kind, text }) => prefix[kind] + text),
    "— End of snapshot —",
  ].join("\n");
}

function escapeText(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function documentHtml(page: Page) {
  return `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>
body{margin:0;background:#faf9f6;color:#1b2634;font:18px/1.55 sans-serif;overflow-wrap:anywhere}
main{margin:auto;padding:5%;max-width:800px}header{color:#086358;font-size:15px;border-bottom:2px solid;padding-bottom:12px}
h1,.heading{line-height:1.25;font-family:serif}h1{font-size:2em}.heading{font-size:1.45em;font-weight:bold}
.item,.row{margin:4px 0 4px 12px}.row{font:15px/1.6 monospace;background:#eceff1;padding:6px}
.quote{border-left:4px solid #086358;padding-left:16px;font-style:italic}
</style><main><header>Fio · Reconstructed reader snapshot · ${escapeText(page.origin)}${page.truncated ? " · truncated" : ""}</header>
<h1>${escapeText(page.title)}</h1>
${page.blocks.map(({ kind, text }) => `<p class="${kind}">${kind === "item" ? "• " : ""}${escapeText(text)}</p>`).join("\n")}</main>`;
}
