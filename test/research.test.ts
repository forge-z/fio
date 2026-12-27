import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { saveWeb } from "../src/web/config.js";
import { researchCommand } from "../src/web/research.js";
import { MAX_RESPONSE_BYTES } from "../src/web/response.js";

const page = { url: "https://example.org/ocean", title: "Tides" };
const key = "fake-exa+credential";
const address = { address: "93.184.216.34" };

function offline(reply: () => Response = () => Response.json({ results: [] })) {
  const calls: { url: string; init: RequestInit }[] = [];
  const hosts: string[] = [];
  const previews: string[] = [];
  const runtime: Parameters<typeof researchCommand>[1] = {
    env: { EXA_API_KEY: `Bearer ${key}` },
    confirm: async (preview) => {
      previews.push(preview);
      return true;
    },
    lookupHost: async (host) => {
      hosts.push(host);
      return [address];
    },
    fetch: async (url, init) => {
      calls.push({ url: String(url), init: init! });
      return reply();
    },
  };
  return {
    runtime,
    calls,
    hosts,
    previews,
    run: (...args: string[]) => researchCommand(args, runtime),
  };
}

function result(output: string) {
  assert.match(output, /^Untrusted Exa data/);
  return JSON.parse(output.slice(output.indexOf("\n")));
}

test("compiled CLI: help and default preview are offline; a pipe cannot approve a charge", () => {
  function cli(...args: string[]) {
    return spawnSync(process.execPath, ["dist/main.js", "research", ...args], {
      env: { EXA_API_KEY_FILE: "" },
      encoding: "utf8",
      input: "yes\n",
    });
  }
  const help = cli("--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--paid/);
  const preview = cli("answer", "What causes tides?");
  assert.equal(preview.status, 0);
  assert.match(preview.stdout, /Offline preview/);
  const refused = cli("answer", "What causes tides?", "--paid");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /interactive owner terminal/);
});

for (const approve of [false, true])
  test(
    `interactive terminal ${approve ? "accepts a fresh challenge" : "refuses a generic yes"} with mocked HTTP`,
    { skip: process.platform !== "linux", timeout: 8000 },
    async (t) => {
      const code = `globalThis.fetch = async () => {
      console.log("mock HTTP");
      return Response.json({results:[${JSON.stringify(page)}]});
    };
    const {main} = await import("./dist/main.js");
    await main(["research", "search", "tides", "--paid"]).catch(e => console.error(e.message));`;
      const child = spawn(
        "script",
        ["-qec", 'node --input-type=module -e "$CODE"', "/dev/null"],
        {
          env: { PATH: process.env.PATH, CODE: code, EXA_API_KEY: key },
        },
      );
      t.after(() => child.kill());
      let output = "",
        replied = false;
      child.stdout.on("data", (chunk) => {
        output += chunk;
        const phrase = output.match(
          /Type '(public \d{4})' to approve ONE paid Exa request:/,
        );
        if (!replied && phrase) {
          replied = true;
          child.stdin.write((approve ? phrase[1] : "yes") + "\r");
        }
      });
      const status = await new Promise((resolve) =>
        child.once("close", resolve),
      );
      assert.equal(status, 0);
      assert.ok(replied);
      assert.equal(output.includes("mock HTTP"), approve);
      if (approve) {
        assert.match(output, /Untrusted Exa data/);
        assert.ok(output.includes(page.url));
      } else assert.match(output, /Cancelled. Nothing sent/);
      assert.ok(!output.includes(key));
    },
  );

test("preview and cancellation don't touch keys, DNS or HTTP", async () => {
  const f = offline();
  f.runtime.env = new Proxy(
    {},
    { get: () => assert.fail("unexpected env access") },
  );
  assert.match(await f.run("contents", page.url), /Offline preview/);
  assert.deepEqual(f.previews, []);
  f.runtime.confirm = async () => false;
  await assert.rejects(f.run("related", page.url, "--paid"), /Cancelled/);
  assert.deepEqual(f.hosts, []);
  assert.deepEqual(f.calls, []);
});

test("bad input, unknown modes, private links and excess budgets fail before confirmation", async () => {
  const f = offline();
  const invalid = [
    ["monitor", "ocean"],
    ["answer", "ocean", "--limit", "1"],
    ["search", "ocean", "--endpoint", "private-value"],
    ["search", "ocean", "--paid"],
    ["search", "ocean", "--limit=1", "--limit=1"],
    ["search", "ocean", "--limit=6"],
    ["related", page.url, "--limit=0"],
    ["search", "ocean", "--since=2025-02-29"],
    ["search", "ocean", "--since=2026-01-02", "--until=2026-01-01"],
    ["search", "ocean", "--domain=private.local"],
    ["search", "ocean", "--domain=https://example.org"],
    ["contents", page.url, page.url],
    ["contents", page.url, "--focus=owner@example.org"],
    ...[
      " ",
      "a ".repeat(251),
      "token=private-value",
      "foo\nbar",
      "127.0.0.1",
      page.url,
    ].map((q) => ["answer", q]),
    ...[
      "file:///private",
      "http://127.0.0.1/",
      "http://[::1]",
      "http://intranet/",
      "https://x.internal/",
      "https://a:b@example.org/",
      page.url + "?token=private-value",
      page.url + "#fragment",
      "https://example.org:8000/",
    ].map((url) => ["related", url]),
  ];
  for (const args of invalid)
    await assert.rejects(
      f.run(...args, "--paid"),
      (error) => !String(error).includes("private-value"),
    );
  assert.deepEqual(f.previews, []);
  assert.deepEqual(f.hosts, []);
  assert.deepEqual(f.calls, []);
});

test("all submitted URL and filter hosts must resolve exclusively to public addresses", async () => {
  const f = offline();
  f.runtime.lookupHost = async () => [address, { address: "10.0.0.1" }];
  for (const args of [
    ["contents", page.url],
    ["related", page.url],
    ["search", "ocean", "--domain=example.org"],
  ])
    await assert.rejects(f.run(...args, "--paid"), /public destination/);
  assert.deepEqual(f.calls, []);
});

test("approved Exa search sends only the previewed filters, with bounded untrusted output", async () => {
  const f = offline(() =>
    Response.json({
      results: [
        {
          ...page,
          title: key,
          highlights: ["\x1b\u009b\u202e" + "t".repeat(1300)],
        },
        { url: "https://notexample.org/" },
        { url: "https://example.org/extra" },
      ],
      costDollars: { total: 0.01 },
      token: key,
    }),
  );
  const output = await f.run(
    "search",
    "ocean",
    "--domain=EXAMPLE.ORG",
    "--since=2024-02-29",
    "--until=2024-03-01",
    "--limit=2",
    "--paid",
  );
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.hosts, ["example.org"]);
  const [{ url, init }] = f.calls;
  assert.equal(url, "https://api.exa.ai/search");
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(new Headers(init.headers).get("x-api-key"), key);
  assert.ok(f.previews[0].endsWith(String(init.body)));
  assert.deepEqual(JSON.parse(String(init.body)), {
    query: "ocean",
    type: "auto",
    numResults: 2,
    includeDomains: ["example.org"],
    startPublishedDate: "2024-02-29T00:00:00.000Z",
    endPublishedDate: "2024-03-01T23:59:59.999Z",
    contents: { highlights: { maxCharacters: 1200 } },
  });
  assert.doesNotMatch(output, /fake-exa|\x1b|\u009b|\u202e/);
  const { sources, reportedUSD } = result(output);
  assert.equal(reportedUSD, 0.01);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].title, "[redacted]");
  assert.equal(sources[0].excerpt.length, 1200);
});

test("answer preserves citation numbers and never presents an unsourced answer", async () => {
  const f = offline(() =>
    Response.json({
      answer: "Ocean tides [2]",
      citations: [
        { url: "javascript:alert()" },
        { ...page, title: encodeURIComponent(key) },
        { url: "http://localhost" },
      ],
    }),
  );
  const output = await f.run("answer", "What causes tides?", "--paid");
  assert.equal(f.calls[0].url, "https://api.exa.ai/answer");
  assert.deepEqual(JSON.parse(String(f.calls[0].init.body)), {
    query: "What causes tides?",
  });
  assert.deepEqual(result(output), {
    answer: "Ocean tides [2]",
    sources: [{ number: 2, url: page.url, title: "[redacted]" }],
  });
  const missing = offline(() =>
    Response.json({ answer: "No sources", citations: [] }),
  );
  await assert.rejects(
    missing.run("answer", "Tides", "--paid"),
    /check usage/i,
  );
});

test("one page of contents or focused highlights, and bounded related pages", async () => {
  for (const [args, path, body] of [
    [
      ["contents", page.url],
      "contents",
      { urls: [page.url], text: { maxCharacters: 6000 } },
    ],
    [
      ["contents", page.url, "--focus", "tides"],
      "contents",
      { urls: [page.url], highlights: { query: "tides", maxCharacters: 1200 } },
    ],
    [
      ["related", page.url],
      "findSimilar",
      {
        url: page.url,
        numResults: 3,
        contents: { highlights: { maxCharacters: 1200 } },
      },
    ],
  ] as const) {
    const f = offline(() =>
      Response.json({
        results: [
          { ...page, text: "Ocean", highlights: ["Tides", "and waves"] },
        ],
      }),
    );
    const output = await f.run(...args, "--paid");
    assert.deepEqual(f.hosts, ["example.org"]);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].url, "https://api.exa.ai/" + path);
    assert.deepEqual(JSON.parse(String(f.calls[0].init.body)), body);
    assert.equal(
      result(output).sources[0].excerpt,
      "text" in body ? "Ocean" : "Tides and waves",
    );
  }
});

test("only the enabled saved Exa key or an explicit override; no fallback to other keys", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fio-research-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = offline();
  const args = ["search", "tides", "--paid", "--config", join(dir, "fio.yaml")];
  const keys = { exa: "fake-saved", tavily: "fake-other" };
  f.runtime.env = { FIO_DATA_DIR: "." };
  saveWeb(dir, { search: ["tavily"], extract: ["exa"], keys });
  await assert.rejects(f.run(...args), /Missing Exa/);
  saveWeb(dir, { search: ["tavily", "exa"], extract: [], keys });
  await f.run(...args);
  f.runtime.env.EXA_API_KEY = "fake-env";
  await f.run(...args);
  f.runtime.env.EXA_API_KEY_FILE = join(dir, "fake-file");
  await assert.rejects(f.run(...args), /Missing Exa/);
  writeFileSync(f.runtime.env.EXA_API_KEY_FILE, "fake-file-value\n");
  await f.run(...args);
  assert.deepEqual(
    f.calls.map(({ init }) => new Headers(init.headers).get("x-api-key")),
    ["fake-saved", "fake-env", "fake-file-value"],
  );
});

test("HTTP, extraction, malformed, oversized and transport failures never leak details or retry", async () => {
  for (const reply of [
    () => new Response(key, { status: 429 }),
    () => new Response(key),
    () =>
      Response.json({
        statuses: [{ status: "error" }],
        results: [{ ...page, text: "partial" }],
      }),
    () => new Response("x".repeat(MAX_RESPONSE_BYTES + 1)),
    () => {
      throw new Error(key);
    },
  ]) {
    const f = offline(reply);
    await assert.rejects(f.run("contents", page.url, "--paid"), (error) => {
      assert.doesNotMatch(String(error), /fake-exa/);
      assert.match(String(error), /may have been billed/);
      return true;
    });
    assert.equal(f.calls.length, 1);
  }
});
