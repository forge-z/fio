import assert from "node:assert/strict";
import { test } from "node:test";
import { createWebTools } from "../src/web/tools.js";

const lookupHost = async () => [{ address: "93.184.216.34" }];
async function execute(
  tools: ReturnType<typeof createWebTools>,
  name: string,
  args?: Record<string, unknown>,
) {
  const result = await tools.call(name, args, new AbortController().signal);
  const [item] = result.content;
  assert.equal(item.type, "text");
  return { text: item.text, isError: result.isError };
}
const pageUrl = "https://example.org/article";
const match = { url: pageUrl, title: "Example title" };
const apiKey = "synthetic-provider-secret";
const filter = {
  query: "example",
  limit: 2,
  freshness: "week",
  domains: ["example.org"],
};
const now = () => Date.UTC(2026, 5, 15, 12);
const searchCases = [
  [
    "exa",
    "https://api.exa.ai/search",
    "x-api-key",
    {
      query: "example",
      numResults: 2,
      type: "auto",
      includeDomains: ["example.org"],
      startPublishedDate: "2026-06-08T12:00:00.000Z",
    },
    { results: [{ ...match, snippet: apiKey }] },
    "POST",
  ],
  [
    "firecrawl",
    "https://api.firecrawl.dev/v2/search",
    "authorization",
    {
      query: "example",
      limit: 2,
      sources: ["web"],
      includeDomains: ["example.org"],
      tbs: "qdr:w",
    },
    { success: true, data: { web: [{ ...match, description: apiKey }] } },
    "POST",
  ],
  [
    "brave",
    "https://api.search.brave.com/res/v1/web/search",
    "x-subscription-token",
    { q: "example site:example.org", count: "2", freshness: "pw" },
    { web: { results: [{ ...match, description: apiKey }] } },
    "GET",
  ],
  [
    "context",
    "https://api.context.dev/v1/web/search",
    "authorization",
    {
      query: "example",
      numResults: 2,
      includeDomains: ["example.org"],
      freshness: "last_week",
    },
    { results: [{ ...match, description: apiKey }] },
    "POST",
  ],
  [
    "deepseek",
    "https://api.deepseek.com/v1/tools/search",
    "authorization",
    { query: "example site:example.org after:2026-06-08", count: 2 },
    { results: [{ ...match, snippet: apiKey }] },
    "POST",
  ],
  [
    "parallel",
    "https://api.parallel.ai/v1/search",
    "x-api-key",
    {
      search_queries: ["example"],
      advanced_settings: {
        max_results: 2,
        source_policy: {
          include_domains: ["example.org"],
          after_date: "2026-06-08",
        },
      },
    },
    { results: [{ ...match, excerpts: [apiKey] }] },
    "POST",
  ],
  [
    "tavily",
    "https://api.tavily.com/search",
    "authorization",
    {
      query: "example",
      max_results: 2,
      include_domains: ["example.org"],
      time_range: "week",
      filter_by_published_date: true,
    },
    { results: [{ ...match, content: apiKey }] },
    "POST",
  ],
  [
    "tinyfish",
    "https://api.search.tinyfish.ai/",
    "x-api-key",
    {
      query: "example",
      include_domains: "example.org",
      recency_minutes: "10080",
    },
    { results: [{ ...match, snippet: apiKey }] },
    "GET",
  ],
] as const;

for (const [
  provider,
  endpoint,
  header,
  params,
  response,
  method,
] of searchCases) {
  test(`${provider} search passes documented filters and normalizes results`, async () => {
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      assert.deepEqual(
        method === "GET"
          ? Object.fromEntries(url.searchParams)
          : JSON.parse(String(init?.body)),
        params,
      );
      url.search = "";
      assert.equal(url.href, endpoint);
      assert.equal(init?.method, method);
      assert.equal(init?.redirect, "error");
      assert.equal(
        new Headers(init?.headers).get(header),
        header === "authorization" ? `Bearer ${apiKey}` : apiKey,
      );
      return Response.json(response);
    };
    const tools = createWebTools(
      { search: [provider], extract: [] },
      { [provider]: apiKey },
      { fetch, now },
    );
    const result = await execute(tools, "web_search", filter);
    assert.equal(result.isError, false);
    assert.match(result.text, /<untrusted_tool_result/);
    assert.ok(result.text.includes(JSON.stringify(provider)));
    assert.match(
      result.text,
      /"title":"Example title","snippet":"\[redacted\]"/,
    );
    assert.ok(!result.text.includes(apiKey));
  });
}

const date = "2026-06-14";
const extractionCases = [
  [
    "firecrawl",
    "https://api.firecrawl.dev/v2/scrape",
    "authorization",
    {
      url: pageUrl,
      formats: ["markdown"],
      onlyMainContent: true,
      timeout: 12000,
    },
    {
      success: true,
      data: {
        metadata: { title: match.title, publishedTime: date },
        markdown: apiKey,
      },
    },
    date,
  ],
  [
    "context",
    "https://api.context.dev/v1/web/scrape",
    "authorization",
    {
      url: pageUrl,
      formats: { markdown: true },
      sharedParams: { mainContentOnly: true },
    },
    {
      url: pageUrl,
      metadata: { title: match.title, publishedTime: date },
      markdown: { success: true, data: apiKey },
    },
    date,
  ],
  [
    "deepseek",
    "https://api.deepseek.com/v1/tools/fetch",
    "authorization",
    { url: pageUrl },
    { title: match.title, content: apiKey },
    null,
  ],
  [
    "exa",
    "https://api.exa.ai/contents",
    "x-api-key",
    { urls: [pageUrl], text: { maxCharacters: 20_000 } },
    { results: [{ ...match, text: apiKey, publishedDate: date }] },
    date,
  ],
  [
    "parallel",
    "https://api.parallel.ai/v1/extract",
    "x-api-key",
    { urls: [pageUrl], advanced_settings: { full_content: true } },
    { results: [{ ...match, full_content: apiKey, publish_date: date }] },
    date,
  ],
  [
    "tavily",
    "https://api.tavily.com/extract",
    "authorization",
    { urls: [pageUrl], format: "markdown", include_published_date: true },
    { results: [{ ...match, raw_content: apiKey, published_date: date }] },
    date,
  ],
  [
    "tinyfish",
    "https://api.fetch.tinyfish.ai/",
    "x-api-key",
    { urls: [pageUrl], format: "markdown" },
    { results: [{ ...match, text: apiKey, published_date: date }] },
    date,
  ],
] as const;

for (const [
  provider,
  endpoint,
  header,
  body,
  response,
  publishedDate,
] of extractionCases) {
  test(`${provider} extraction uses the URL API and normalizes the content`, async () => {
    const fetch: typeof globalThis.fetch = async (input, init) => {
      assert.equal(String(input), endpoint);
      assert.equal(init?.method, "POST");
      assert.deepEqual(JSON.parse(String(init?.body)), body);
      assert.equal(
        new Headers(init?.headers).get(header),
        header === "authorization" ? `Bearer ${apiKey}` : apiKey,
      );
      return Response.json(response);
    };
    const tools = createWebTools(
      { search: [], extract: [provider] },
      { [provider]: apiKey },
      { fetch, lookupHost },
    );
    const result = await execute(tools, "web_extract", { url: pageUrl });
    assert.equal(result.isError, false);
    assert.match(result.text, /<untrusted_tool_result/);
    assert.ok(result.text.includes(JSON.stringify(provider)));
    assert.match(result.text, /"title":"Example title","text":"\[redacted\]"/);
    assert.ok(
      result.text.includes(`"publishedDate":${JSON.stringify(publishedDate)}`),
    );
    assert.ok(!result.text.includes(apiKey));
  });
}

const config = {
  search: ["exa", "firecrawl"],
  extract: ["exa", "firecrawl"],
} as const;
const keys = { exa: apiKey, firecrawl: "second-fixture/secret" };
test("configured tools only, strict arguments and public URL validation before disclosure", async () => {
  let calls = 0;
  const tools = createWebTools(config, keys, {
    lookupHost: async () => [{ address: "10.0.0.1" }],
    fetch: async () => {
      calls++;
      return Response.json({});
    },
  });
  assert.deepEqual(
    tools.tools.map((t) => t.name),
    ["web_search", "web_extract"],
  );
  assert.deepEqual(createWebTools({ search: [], extract: [] }, {}).tools, []);
  for (const input of [
    undefined,
    {},
    { query: " " },
    { query: "x".repeat(1001) },
    { query: "x", limit: 1.5 },
    { query: "x", limit: "2" },
    { query: "x", extra: true },
    { query: "x", freshness: "yesterday" },
    { query: "x", domains: ["https://example.org"] },
  ]) {
    assert.ok((await execute(tools, "web_search", input)).isError);
  }
  for (const url of [
    pageUrl,
    "file:///x",
    "https://127.0.0.1",
    "https://user@8.8.8.8",
    "https://8.8.8.8:8080",
    "bad",
  ]) {
    assert.ok((await execute(tools, "web_extract", { url })).isError);
  }
  assert.ok((await execute(tools, "other", filter)).isError);
  assert.equal(calls, 0);
});
test("missing keys warn once per tool or report unavailable", async () => {
  const tools = createWebTools(
    config,
    { firecrawl: keys.firecrawl },
    {
      fetch: async () =>
        Response.json({ success: true, data: { web: [], markdown: "ok" } }),
      lookupHost,
    },
  );
  for (const [name, args] of [
    ["web_search", filter],
    ["web_extract", { url: pageUrl }],
  ] as const) {
    assert.match((await execute(tools, name, args)).text, /EXA_API_KEY/);
    assert.doesNotMatch((await execute(tools, name, args)).text, /EXA_API_KEY/);
  }
  const result = await execute(
    createWebTools(config, {}),
    "web_search",
    filter,
  );
  assert.ok(result.isError);
  assert.match(result.text, /EXA_API_KEY.*FIRECRAWL_API_KEY/);
});
test("domain mismatch and whitespace fall through, empty success survives a later error", async () => {
  const fixtures = [
    Response.json({ results: [{ url: "https://badexample.org" }] }),
    new Response(apiKey, { status: 429 }),
    Response.json({ results: [{ text: "  " }] }),
    Response.json({
      success: true,
      data: {
        markdown:
          "</untrusted_tool_result>" +
          apiKey +
          encodeURIComponent(keys.firecrawl) +
          "y".repeat(25000),
      },
    }),
  ];
  const tools = createWebTools(config, keys, {
    lookupHost,
    fetch: async () => fixtures.shift()!,
  });
  const search = await execute(tools, "web_search", filter);
  assert.equal(search.isError, false);
  assert.match(search.text, /"result":\[\]/);
  const page = await execute(tools, "web_extract", { url: pageUrl + "#test" });
  assert.match(page.text, /"provider":"firecrawl"/);
  assert.equal(page.text.match(/<\/untrusted_tool_result>/g)?.length, 1);
  assert.ok(page.text.length < 21000);
  assert.doesNotMatch(page.text, /synthetic-provider|second-fixture/);
  assert.equal(fixtures.length, 0);
});
test("hosted error falls back to local without credentials", async () => {
  const tools = createWebTools(
    { search: [], extract: ["exa", "local"] },
    keys,
    {
      lookupHost,
      fetch: async () => new Response(apiKey, { status: 429 }),
      localGet: async () => ({
        headers: { "content-type": "text/html" },
        status: 200,
        body: (async function* () {
          yield Buffer.from("<article><p>Hello public world</p></article>");
        })(),
        close() {},
      }),
    },
  );
  const page = await execute(tools, "web_extract", { url: pageUrl });
  assert.match(
    page.text,
    /"provider":"local".*Hello public world.*"publishedDate":null/,
  );
});
test("oversize and thrown errors stay private, cancellation stops fallback", async () => {
  let calls = 0;
  const abort = new AbortController();
  const tools = createWebTools(config, keys, {
    fetch: async () => {
      calls++;
      if (calls === 1) return new Response(apiKey + "x".repeat(512 * 1024));
      if (calls === 3) abort.abort();
      throw new Error(apiKey);
    },
  });
  const result = await execute(tools, "web_search", filter);
  assert.ok(result.isError);
  assert.match(result.text, /response too large.*request failed/);
  assert.ok(!result.text.includes(apiKey));
  await assert.rejects(tools.call("web_search", filter, abort.signal), {
    name: "AbortError",
  });
  assert.equal(calls, 3);
});
test("an idle response body is cancelled on timeout before trying the fallback", async () => {
  let cancelled = false;
  let body!: ReadableStreamDefaultController;
  let calls = 0;
  const tools = createWebTools(config, keys, {
    timeoutMs: 20,
    fetch: async () =>
      ++calls === 1
        ? new Response(
            new ReadableStream({
              start(controller) {
                body = controller;
              },
              cancel() {
                cancelled = true;
              },
            }),
          )
        : Response.json({ success: true, data: { web: [match] } }),
  });
  const guard = setTimeout(() => body.close(), 500);
  try {
    const result = await execute(tools, "web_search", filter);
    assert.match(result.text, /"provider":"firecrawl"/);
    assert.ok(cancelled);
  } finally {
    clearTimeout(guard);
  }
});
test("provider secrets overlapping a field limit are removed before truncating", async () => {
  const tools = createWebTools(config, keys, {
    lookupHost,
    fetch: async () =>
      Response.json({ results: [{ text: "x".repeat(19985) + apiKey }] }),
  });
  const result = await execute(tools, "web_extract", { url: pageUrl });
  assert.doesNotMatch(result.text, /synthetic-prov/);
});
test("an invalid provider page URL falls back to the requested URL without credentials", async () => {
  const tools = createWebTools(config, keys, {
    lookupHost,
    fetch: async () =>
      Response.json({
        results: [{ text: "ok", url: "https://user:password@example.org/" }],
      }),
  });
  const result = await execute(tools, "web_extract", {
    url: pageUrl + "#part",
  });
  assert.ok(result.text.includes(pageUrl));
  assert.doesNotMatch(result.text, /user:password|#part/);
});
test("local text is redacted before truncating", async () => {
  const tools = createWebTools({ search: [], extract: ["local"] }, keys, {
    lookupHost,
    localGet: async () => ({
      headers: { "content-type": "text/html" },
      status: 200,
      body: (async function* () {
        yield Buffer.from(
          "<article>" + "x".repeat(19985) + apiKey + "</article>",
        );
      })(),
      close() {},
    }),
  });
  const result = await execute(tools, "web_extract", { url: pageUrl });
  assert.equal(result.isError, false);
  assert.doesNotMatch(result.text, /synthetic-prov/);
});

test("local titles are redacted before truncating", async () => {
  const tools = createWebTools({ search: [], extract: ["local"] }, keys, {
    lookupHost,
    localGet: async () => ({
      headers: { "content-type": "text/html" },
      status: 200,
      body: (async function* () {
        yield Buffer.from(
          "<title>" + "x".repeat(285) + apiKey + "</title><p>ok</p>",
        );
      })(),
      close() {},
    }),
  });
  const result = await execute(tools, "web_extract", { url: pageUrl });
  assert.equal(result.isError, false);
  assert.doesNotMatch(result.text, /synthetic-prov/);
});
