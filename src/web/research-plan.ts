import { parseArgs } from "node:util";

export const usage = `Usage: fio research <operation> <public input> [options] [--config file] [--paid]
  search "topic"   [--limit 1-5] [--domain host] [--since YYYY-MM-DD] [--until YYYY-MM-DD]
  contents URL     [--focus "topic"]   One public page; focus selects highlights
  answer "question"                    Answer with source links
  related URL      [--limit 1-5]       Exa Find Similar (legacy)
Offline preview by default. --paid requires fresh confirmation in the owner's
terminal for one billable Exa request. Public text or plain HTTP(S) links only.
No retries or fallback. Set spending limits at Exa. See docs/research.md.`;

export const PAGE_CHARS = 6000;
export const HIGHLIGHT_CHARS = 1200;

export type Plan = {
  path: "search" | "contents" | "answer" | "findSimilar";
  body: object;
  check?: URL;
  limit: number;
};

function options(args: string[]) {
  const string = { type: "string" } as const;
  try {
    const { values, tokens } = parseArgs({
      args,
      tokens: true,
      options: {
        limit: string,
        domain: string,
        since: string,
        until: string,
        focus: string,
        paid: { type: "boolean" },
        config: string,
      },
    });
    if (
      tokens.length === Object.keys(values).length &&
      (values.config === undefined || values.config.trim())
    )
      return values;
  } catch {
    // Argument parser diagnostics can include private input.
  }
  throw new Error(usage);
}

// A conservative syntax check is not a privacy classifier. The operator
// still has to attest that the text (including any names) is public.
function topic(value: string) {
  if (
    !value.trim() ||
    value.length > 500 ||
    !/^[\p{L}\p{M}\p{N} '’"(),.?!%+–-]+$/u.test(value) ||
    /\.[^ ]|\b(?:localhost|bearer|password|api[ -]?key)\b|[a-z0-9-]{32}/i.test(
      value,
    )
  )
    throw new Error(
      "Use plain public text (1-500 characters), not links, credentials or identifiers.",
    );
  return value.trim();
}

function domain(value: string) {
  return (
    value.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(value) &&
    !/\.(localhost|local|internal|home|lan|arpa|onion|invalid|test)$/i.test(
      value,
    )
  );
}

// No DNS during preview or for provider-returned links. Before sending a
// user-supplied host we also require every DNS answer to be public.
export function sourceUrl(value: string) {
  if (value.length > 2048 || !/^https?:\/\/[^\s\\\p{C}]+$/iu.test(value))
    return;
  const url = URL.parse(value);
  if (
    url &&
    domain(url.hostname) &&
    !url.port &&
    !url.username &&
    !url.password
  )
    return url;
}

function page(value: string) {
  const url = sourceUrl(value);
  if (!url || !/^https?:\/\/[a-z0-9.-]+(?:\/[a-z0-9._~/-]*)?$/i.test(value))
    throw new Error(
      "Use a plain public HTTP(S) URL without credentials, port, query or fragment.",
    );
  return url;
}

function date(value: string | undefined, end = false) {
  if (value === undefined) return;
  const iso = value + (end ? "T23:59:59.999Z" : "T00:00:00.000Z");
  if (
    !/^\d{4}-\d\d-\d\d$/.test(value) ||
    !Number.isFinite(Date.parse(iso)) ||
    new Date(iso).toISOString() !== iso
  )
    throw new Error("Use a valid date (YYYY-MM-DD).");
  return iso;
}

function build(
  action: string,
  input: string,
  args: ReturnType<typeof options>,
): Plan {
  const { limit = "3", domain: host, since, until, focus } = args;
  if (
    !input ||
    input.startsWith("-") ||
    !/^[1-5]$/.test(limit) ||
    (action !== "search" &&
      (host !== undefined || since !== undefined || until !== undefined)) ||
    (action !== "contents" && focus !== undefined) ||
    (action !== "search" && action !== "related" && args.limit !== undefined)
  )
    throw new Error(usage);
  const numResults = Number(limit);
  const contents = { highlights: { maxCharacters: HIGHLIGHT_CHARS } };
  switch (action) {
    case "search": {
      if (host !== undefined && !domain(host))
        throw new Error("Use one public hostname for --domain.");
      const startPublishedDate = date(since);
      const endPublishedDate = date(until, true);
      if (
        startPublishedDate &&
        endPublishedDate &&
        startPublishedDate > endPublishedDate
      )
        throw new Error("--since must not be later than --until.");
      return {
        path: "search",
        limit: numResults,
        check: host ? new URL(`https://${host}`) : undefined,
        body: {
          query: topic(input),
          type: "auto",
          numResults,
          contents,
          includeDomains: host ? [host.toLowerCase()] : undefined,
          startPublishedDate,
          endPublishedDate,
        },
      };
    }
    case "answer":
      return { path: "answer", limit: 10, body: { query: topic(input) } };
    case "contents": {
      const check = page(input);
      const mode =
        focus === undefined
          ? { text: { maxCharacters: PAGE_CHARS } }
          : {
              highlights: {
                maxCharacters: HIGHLIGHT_CHARS,
                query: topic(focus),
              },
            };
      return {
        path: "contents",
        check,
        limit: 1,
        body: { urls: [check.href], ...mode },
      };
    }
    case "related": {
      const check = page(input);
      return {
        path: "findSimilar",
        check,
        limit: numResults,
        body: { url: check.href, numResults, contents },
      };
    }
    default:
      throw new Error(usage);
  }
}

export function researchPlan([action, input, ...rest]: string[]) {
  const args = options(rest);
  return {
    plan: build(action, input, args),
    paid: args.paid,
    config: args.config,
  };
}
