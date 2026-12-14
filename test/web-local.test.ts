import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertPublicNetworkUrl,
  extractLocalPage,
  LocalPageError,
  type LocalGet,
  type LookupHost,
} from "../src/web/local.js";

const url = "https://example.org/";
const ip = "93.184.216.34";
const lookup: LookupHost = async () => [{ address: ip }];
const signal = new AbortController().signal;

function response(
  status: number,
  headers: Record<string, string>,
  ...chunks: Buffer[]
) {
  return {
    status,
    headers,
    body: (async function* () {
      yield* chunks;
    })(),
    close() {},
  };
}

test("public URLs require standard HTTP(S), no credentials and only global addresses", async () => {
  for (const host of [
    "localhost",
    "a.localhost.",
    "a.local",
    "a.internal",
    "a.home.arpa",
    "intranet",
    "u:p@example.org",
    "example.org:8080",
    "0",
    "0x7f000001",
    "10.0.0.1",
    "100.64.1.1",
    "169.254.169.254",
    "172.31.0.1",
    "192.168.1.1",
    "198.18.1.1",
    "203.0.113.1",
    "224.0.0.1",
    "255.255.255.255",
    "[::]",
    "[::1]",
    "[::ffff:7f00:1]",
    "[fc00::1]",
    "[fe80::1]",
    "[2001:db8::1]",
    "[2002::1]",
    "[3fff::1]",
  ])
    await assert.rejects(
      assertPublicNetworkUrl(new URL("http://" + host), lookup),
      LocalPageError,
      host,
    );
  await assert.rejects(
    assertPublicNetworkUrl(new URL("ftp://example.org"), lookup),
    LocalPageError,
  );
  for (const answers of [
    [],
    [ip, "127.0.0.1"],
    ["not-an-ip"],
    ["::ffff:10.0.0.1"],
  ]) {
    await assert.rejects(
      assertPublicNetworkUrl(new URL(url), async () =>
        answers.map((address) => ({ address })),
      ),
      LocalPageError,
    );
  }
  await assertPublicNetworkUrl(
    new URL("https://[2606:4700:4700::1111]/"),
    async () => assert.fail(),
  );
});

test("each redirect uses its checked IP and rejects rebinding before connecting", async () => {
  let lookups = 0,
    calls = 0,
    closed = 0;
  const get: LocalGet = async (target, _, address) => {
    assert.equal(target.href, url);
    assert.equal(address, ip);
    calls++;
    return {
      ...response(302, { location: "/next" }),
      close() {
        closed++;
      },
    };
  };
  await assert.rejects(
    extractLocalPage(url + "#hash", signal, 100, 100, get, async () => [
      { address: lookups++ ? "10.0.0.1" : ip },
    ]),
    LocalPageError,
  );
  assert.deepEqual([lookups, calls, closed], [2, 1, 1]);
});

test("redirects are bounded and checked before fetching", async () => {
  for (const location of [
    "http://[::1]/",
    "https://x.local",
    "file:///etc/hosts",
    "//example.org:81",
    "/loop",
  ]) {
    let calls = 0;
    await assert.rejects(
      extractLocalPage(
        url,
        signal,
        100,
        100,
        async () => {
          calls++;
          return response(307, { location });
        },
        lookup,
      ),
      LocalPageError,
    );
    assert.equal(calls, location === "/loop" ? 5 : 1);
  }
});

test("reads main text across chunks without rendering or fetching embedded resources", async () => {
  const html = Buffer.from(
    "<head><title>One &amp; two</title></head>outside<main><nav>menu</nav><script>bad()</script><p>Hi <b>😀</b>!</p><iframe src='/more'>bad</iframe><style>css</style><p>good</p></main>",
  );
  const get: LocalGet = async (target) =>
    target.pathname === "/"
      ? response(301, { location: "/page#part" })
      : response(
          200,
          { "content-type": "text/html; charset=UTF-8" },
          ...Array.from(html, (b) => Buffer.from([b])),
        );
  const page = await extractLocalPage(
    url,
    signal,
    html.length,
    100,
    get,
    lookup,
  );
  assert.equal(page.title, "One & two");
  assert.equal(page.url, url + "page");
  assert.equal(page.text.replace(/\s+/g, " "), "Hi 😀! good");
  assert.equal(
    (await extractLocalPage(url, signal, html.length, 2, get, lookup)).text,
    "Hi",
  );
});

test("rejects oversized, encoded, non-HTML and failed responses and always closes", async () => {
  for (const r of [
    response(200, {}, Buffer.from("abc"), Buffer.from("é")),
    response(200, { "content-length": "5" }),
    response(200, { "content-encoding": "gzip" }),
    response(200, { "content-type": "application/json; x=html" }),
    response(404, {}),
  ]) {
    let closed = false;
    await assert.rejects(
      extractLocalPage(
        url,
        signal,
        4,
        10,
        async () => ({
          ...r,
          close() {
            closed = true;
          },
        }),
        lookup,
      ),
      LocalPageError,
    );
    assert.ok(closed);
  }
});

test(
  "cancellation interrupts pending DNS and prevents fetching",
  { timeout: 1000 },
  async () => {
    const controller = new AbortController();
    const result = extractLocalPage(
      url,
      controller.signal,
      1,
      1,
      async () => assert.fail(),
      () => new Promise(() => {}),
    );
    controller.abort();
    await assert.rejects(result, { name: "AbortError" });
  },
);

test("deeply nested HTML fails early and closes the stream", async () => {
  let closed = false;
  await assert.rejects(
    extractLocalPage(
      url,
      signal,
      512 * 1024,
      100,
      async () => ({
        ...response(200, {}, Buffer.from("<div>".repeat(257))),
        close() {
          closed = true;
        },
      }),
      lookup,
    ),
    /nesting too deep/,
  );
  assert.ok(closed);
});
