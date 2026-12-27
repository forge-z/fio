import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { kitty, save } from "../src/browser/cli.js";
import {
  launchOptions,
  pipe,
  sizes,
  snapshot,
} from "../src/browser/chromium.js";
import {
  documentHtml,
  loadPage,
  plainText,
  reader,
} from "../src/browser/page.js";
import type { LocalGet, LookupHost } from "../src/web/local.js";

const origin = "https://reader.example";
const ip = "93.184.216.34";
const lookup: LookupHost = async () => [{ address: ip }];
const signal = new AbortController().signal;
const html = `<title>One &amp; two</title><base href="https://bad.example/">
<meta http-equiv="refresh" content="0;url=https://bad.example/">
<style>@import url(//bad.example/)</style><link rel=prefetch href="//bad.example/">
<body onload="active()"><h1>Report</h1><p>Here is <b>text 😀</b>.</p>
<script>active()</script><svg><text>active</text></svg><span hidden>active</span>
<iframe src="file:///hidden">active</iframe><img src="http://localhost/" onerror="active()">
<form><input value="active"><button>active</button></form>
<ul><li><a href="javascript:active()">A link</a></li></ul>
<table><tr><td>Alpha</td><td>Beta</td></tr></table>
<p>&lt;img&gt; &amp; &lt;/style&gt;&lt;script&gt; &#27;]52;x\u0007\u009b\u202e</p>`;

test("browser checks and pins one request, reconstructs only inert text blocks", async () => {
  let calls = 0,
    resolutions = 0,
    closed = 0;
  const get: LocalGet = async (url, receivedSignal, address) => {
    calls++;
    assert.equal(url.href, origin + "/story");
    assert.equal(receivedSignal, signal);
    assert.equal(address, ip);
    return {
      status: 200,
      headers: {
        "content-type": "text/html; charset=UTF-8",
        "set-cookie": ["example=value"],
      },
      body: (async function* () {
        for (const byte of Buffer.from(html)) yield Buffer.from([byte]);
      })(),
      close() {
        closed++;
      },
    };
  };
  const page = await loadPage(origin + "/story", signal, get, async (host) => {
    assert.equal(host, "reader.example");
    return [{ address: resolutions++ ? "127.0.0.1" : ip }];
  });
  assert.deepEqual([calls, resolutions, closed], [1, 1, 1]);
  const text = plainText(page);
  assert.match(
    text,
    /One & two\n\n## Report\nHere is text 😀\.\n• A link\nAlpha \| Beta/,
  );
  assert.doesNotMatch(
    text,
    /active|example=value|[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/u,
  );
  const reconstructed = documentHtml(page);
  assert.match(reconstructed, /default-src 'none'/);
  assert.match(
    reconstructed,
    /&lt;img&gt; &amp; &lt;\/style&gt;&lt;script&gt;/,
  );
  assert.doesNotMatch(
    reconstructed,
    /active|bad\.example|localhost|file:|<script|<img|<iframe|href=|src=|onload|<form|refresh|url\(/i,
  );
});

test("browser rejects unapproved destinations, private or mixed DNS and abort before GET", async () => {
  let connections = 0;
  const never: LocalGet = async () => {
    connections++;
    throw Error();
  };
  for (const input of [
    "file:///example",
    "javascript:void(0)",
    "https:example.org",
    "https:///example.org",
    "about:blank",
    "https://user:pw@reader.example",
    "https://@reader.example",
    origin + ":8443/",
    origin + "?token=fake",
    origin + "/#hash",
    origin + "/\u001b",
    origin + "\\x",
    "http://localhost",
    "http://127.1",
    "http://0x7f000001",
    "http://[::ffff:10.0.0.1]/",
    "http://[fc00::1]",
    "http://169.254.169.254",
  ])
    await assert.rejects(loadPage(input, signal, never, lookup));
  await assert.rejects(
    loadPage(origin, signal, never, async () => [
      { address: ip },
      { address: "10.0.0.1" },
    ]),
  );
  await assert.rejects(loadPage(origin, AbortSignal.abort(), never, lookup), {
    name: "AbortError",
  });
  assert.equal(connections, 0);
});

test("no second GET on redirects, includes limits on responses and closes even on rejection", async () => {
  const cases: [number, Record<string, string>, Buffer?][] = [
    [301, { location: origin + "/other" }],
    [302, { location: "http://localhost/" }],
    [307, { location: "https://other.example/" }],
    [404, {}],
    [200, { "content-type": "application/json" }],
    [200, { "content-encoding": "gzip" }],
    [200, { "content-disposition": "attachment" }],
    [200, { "content-length": "1048577" }],
    [200, {}, Buffer.alloc(1048577)],
    [200, {}, Buffer.from([255])],
    [200, {}, Buffer.from("<div>".repeat(129))],
  ];
  for (const [status, headers, data] of cases) {
    let calls = 0,
      closed = 0;
    await assert.rejects(
      loadPage(
        origin,
        signal,
        async () => {
          calls++;
          return {
            status,
            headers: { "content-type": "text/html", ...headers },
            body: (async function* () {
              yield data ?? Buffer.from("text");
            })(),
            close() {
              closed++;
            },
          };
        },
        lookup,
      ),
    );
    assert.deepEqual([calls, closed], [1, 1]);
  }
  const page = reader(origin, "<p>" + "X".repeat(50000));
  assert.equal(page.truncated, true);
  assert.equal(page.blocks[0].text.length, 48000);
  assert.throws(() => reader(origin, "<script>only</script>"));
});

// A synthetic black RGB PNG. No network, terminal emulator or browser needed.
function fixturePng() {
  function chunk(tag: string, data: Buffer) {
    const body = Buffer.concat([Buffer.from(tag), data]);
    const length = Buffer.alloc(4),
      checksum = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    checksum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, checksum]);
  }
  const { width, height } = sizes.phone;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.alloc(height * (1 + 3 * width)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("Chromium launch isolates the profile, network and environment and never disables sandboxing", () => {
  const { args, env } = launchOptions("/synthetic/chromium", "/synthetic/home");
  assert.ok(args.includes("--remote-debugging-pipe"));
  assert.ok(args.includes("--user-data-dir=/synthetic/home/profile"));
  for (const flag of [
    "--net",
    "--map-current-user",
    "--pid",
    "--kill-child",
    "--no-new-privs",
  ])
    assert.ok(args.includes(flag));
  assert.doesNotMatch(
    args.join(" "),
    /sandbox|remote-debugging-port|https?:|file:|proxy-server|disable-web-security|ignore-certificate/,
  );
  assert.equal(env.HOME, "/synthetic/home");
  assert.equal(env.TMPDIR, env.HOME);
  assert.deepEqual(Object.keys(env).sort(), [
    "DBUS_SESSION_BUS_ADDRESS",
    "DBUS_SYSTEM_BUS_ADDRESS",
    "HOME",
    "LANG",
    "PATH",
    "TMPDIR",
    "XDG_CACHE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_RUNTIME_DIR",
  ]);
});

test("private debugger pipe disables scripts and network before content and clips a second phone slice", async () => {
  const input = new PassThrough(),
    output = new PassThrough();
  const png = fixturePng();
  const methods: string[] = [];
  output.on("data", (chunk: Buffer) => {
    const { method, params, id, sessionId } = JSON.parse(
      chunk.toString().slice(0, -1),
    );
    methods.push(method);
    if (method === "Target.createTarget")
      assert.deepEqual(params, { url: "about:blank" });
    if (method === "Emulation.setScriptExecutionDisabled")
      assert.equal(params.value, true);
    if (method === "Network.setBlockedURLs")
      assert.deepEqual(params.urls, ["*"]);
    if (method === "Network.emulateNetworkConditions")
      assert.equal(params.offline, true);
    if (method === "Page.setDocumentContent") {
      assert.equal(sessionId, "test");
      assert.match(params.html, /Reconstructed reader snapshot/);
      assert.doesNotMatch(params.html, /bad\.example|<script|localhost/i);
    }
    if (method === "Page.captureScreenshot")
      assert.deepEqual(params.clip, { x: 0, y: 844, ...sizes.phone, scale: 1 });
    const result = {
      targetId: "tab",
      sessionId: "test",
      frameTree: { frame: { id: "frame" } },
      cssContentSize: { height: 1500 },
      data: png.toString("base64"),
    };
    input.write('{"method":"event"}\0');
    const response = JSON.stringify({ id, sessionId, result });
    input.write(response.slice(0, 8));
    input.write(response.slice(8) + "\0");
  });
  const image = await snapshot(
    pipe(input, output),
    reader(origin, html),
    "phone",
    2,
  );
  assert.deepEqual(image, { png, slices: 2 });
  assert.deepEqual(methods, [
    "Target.createTarget",
    "Target.attachToTarget",
    "Emulation.setScriptExecutionDisabled",
    "Network.enable",
    "Network.setBlockedURLs",
    "Network.emulateNetworkConditions",
    "Emulation.setDeviceMetricsOverride",
    "Page.getFrameTree",
    "Page.setDocumentContent",
    "Page.getLayoutMetrics",
    "Page.captureScreenshot",
  ]);
  input.destroy();
  output.destroy();
});

test("protocol errors, invalid PNG and missing slices fail closed", async () => {
  for (const message of [
    '{"id":1,"error":{"message":"bad"}}',
    '{"id":2,"result":{}}',
    "malformed",
  ]) {
    const input = new PassThrough();
    input.end(message + "\0");
    await assert.rejects(
      pipe(input, new PassThrough())("Target.createTarget", {}),
    );
  }
  const reply = async () => ({
    sessionId: "test",
    frameTree: { frame: { id: "test" } },
    cssContentSize: { height: 844 },
    data: "invalid",
  });
  await assert.rejects(
    snapshot(reply, reader(origin, html), "phone", 2),
    /Missing slice/,
  );
  await assert.rejects(
    snapshot(reply, reader(origin, html), "phone", 1),
    /Invalid snapshot/,
  );
});

test("Kitty output uses only base64 and fixed commands, and saves are exclusive and private", async (t) => {
  const data = Buffer.alloc(4800, 27);
  const image = kitty(data, "desktop", 80, 24);
  assert.match(
    image,
    /^\x1b_Ga=T,f=100,q=2,c=\d+,m=1;[A-Za-z0-9+/]{4096}\x1b\\\x1b_Gm=0;[A-Za-z0-9+/=]+\x1b\\$/,
  );
  const dir = await mkdtemp(join(process.cwd(), ".browser-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "shot.png"),
    link = join(dir, "link.png");
  const png = fixturePng();
  await save(file, png);
  if (process.platform !== "win32") {
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    await symlink(file, link);
    await assert.rejects(save(link, data));
  }
  await assert.rejects(save(file, data));
  assert.deepEqual(await readFile(file), png);
});

test("compiled browser entry has local help, no URL/JS flags or unattended browsing, and no install fallback", () => {
  function run(...args: string[]) {
    return spawnSync(process.execPath, ["dist/main.js", "browser", ...args], {
      encoding: "utf8",
      env: {},
      input: origin + "\nopen\n",
      timeout: 5000,
    });
  }
  const help = run("--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Reconstructed reader snapshots/);
  assert.match(run("status").stderr, /FIO_BROWSER_BINARY|non-root Linux/);
  for (const args of [["read"], ["view", "phone"], ["screenshot", "new.png"]]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /private interactive terminal/);
  }
  for (const args of [
    ["read", origin],
    ["view", "--eval", "active()"],
    ["screenshot", "../out.png"],
    ["view", "desktop", "0"],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage:/);
    assert.doesNotMatch(result.stderr, /reader\.example|active\(/);
  }
});
