import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import {
  ALLOW,
  DENY,
  decide,
  fioApprovalGate,
  isMcpTool,
} from "../packages/fio-pi-acp/lib/gate.js";
import { GATE_NAME, installGate } from "../packages/fio-pi-acp/lib/host.js";
import {
  guardPermissions,
  normalizeOptions,
} from "../packages/fio-pi-acp/lib/permissions.js";
import { checkArgs, UsageError } from "../packages/fio-pi-acp/lib/settings.js";

const ADAPTER = fileURLToPath(
  new URL("../packages/fio-pi-acp/", import.meta.url),
);
const PI = "@earendil-works/pi-coding-agent";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "fio-pimcp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A directory that looks like a Pi package; importing it leaves a marker. */
function plantPi(root: string, marker: string) {
  const dir = join(root, "node_modules", PI);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: PI, version: "1.10.0", type: "module" }),
  );
  writeFileSync(
    join(dir, "index.js"),
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "loaded");`,
  );
  return dir;
}

const ask = (options: { optionId: string; name: string; kind: string }[]) => ({
  jsonrpc: "2.0",
  id: 7,
  method: "session/request_permission",
  params: { sessionId: "s", toolCall: { toolCallId: "t" }, options },
});
const SELECT = [
  { optionId: "choice-0", name: "Allow", kind: "allow_once" },
  { optionId: "choice-1", name: "Deny", kind: "allow_once" },
];

/** Runs one permission round trip through `guardPermissions`. */
async function roundTrip(request: unknown, answer: unknown) {
  const sent: any[] = [];
  const inbound = new TransformStream<any, any>();
  const guarded = guardPermissions({
    readable: inbound.readable,
    writable: new WritableStream<any>({ write: (m) => void sent.push(m) }),
  });
  const writer = guarded.writable.getWriter();
  await writer.write(request);
  const reader = guarded.readable.getReader();
  const feed = inbound.writable.getWriter();
  await feed.write(answer);
  const { value } = await reader.read();
  await writer.close();
  return { sent, received: value };
}

test("Deny-like options are offered as reject kinds, never as allow", () => {
  assert.deepEqual(
    normalizeOptions([
      ...SELECT,
      { optionId: "n", name: "No", kind: "allow_once" },
      { optionId: "r", name: "Reject always", kind: "allow_always" },
      { optionId: "c", name: "Cancel", kind: "allow_once" },
      { optionId: "x", name: "None of these", kind: "allow_once" },
      { optionId: "y", name: "Not now", kind: "allow_once" },
      { optionId: "z", name: "Allow", kind: "reject_once" },
    ]).map((o: { kind: string }) => o.kind),
    [
      "allow_once",
      "reject_once",
      "reject_once",
      "reject_always",
      "reject_once",
      "allow_once",
      "allow_once",
      "reject_once",
    ],
  );
});

test("the permission stream rejects cancelled, failed and invalid answers", async () => {
  const selected = (optionId: string) => ({
    jsonrpc: "2.0",
    id: 7,
    result: { outcome: { outcome: "selected", optionId } },
  });
  const deny = { outcome: { outcome: "selected", optionId: "choice-1" } };
  const allowed = await roundTrip(ask(SELECT), selected("choice-0"));
  assert.deepEqual(
    allowed.sent[0].params.options.map((o: { kind: string }) => o.kind),
    ["allow_once", "reject_once"],
  );
  assert.deepEqual(allowed.received.result, {
    outcome: { outcome: "selected", optionId: "choice-0" },
  });
  for (const answer of [
    { jsonrpc: "2.0", id: 7, result: { outcome: { outcome: "cancelled" } } },
    { jsonrpc: "2.0", id: 7, error: { code: -32603, message: "gone" } },
    selected("choice-9"),
    { jsonrpc: "2.0", id: 7, result: {} },
  ])
    assert.deepEqual(
      (await roundTrip(ask(SELECT), answer)).received.result,
      deny,
    );
  const none = await roundTrip(
    ask([{ optionId: "a", name: "A", kind: "allow_once" }]),
    { jsonrpc: "2.0", id: 7, result: { outcome: { outcome: "cancelled" } } },
  );
  assert.deepEqual(none.received.result, { outcome: { outcome: "cancelled" } });
});

test("the gate runs an MCP tool only after an explicit Allow", async () => {
  const titles: string[] = [];
  const ctx = (answer: () => Promise<unknown>, extra = {}) => ({
    hasUI: true,
    ui: {
      select: async (title: string, options: string[]) => {
        titles.push(title);
        assert.deepEqual(options, [ALLOW, DENY]);
        return answer();
      },
    },
    ...extra,
  });
  const call = { toolName: "mcp__web__fake_probe", input: { nonce: "n1" } };
  assert.equal(
    await decide(
      call,
      ctx(async () => ALLOW),
    ),
    undefined,
  );
  assert.match(titles[0]!, /mcp__web__fake_probe.*n1/);
  for (const answer of [
    async () => DENY,
    async () => undefined,
    async () => "allow",
    async () => {
      throw new Error("connection closed");
    },
  ])
    assert.equal((await decide(call, ctx(answer)))?.block, true);
  assert.equal((await decide(call, { hasUI: false }))?.block, true);
  const aborted = AbortSignal.abort();
  assert.equal(
    (
      await decide(
        call,
        ctx(async () => ALLOW, { signal: aborted }),
      )
    )?.block,
    true,
  );
  const read = { toolName: "read_mcp_resource", input: {} };
  assert.equal(
    (
      await decide(
        read,
        ctx(async () => DENY),
      )
    )?.block,
    true,
  );
  const before = titles.length;
  assert.equal(
    await decide(
      { toolName: "bash", input: {} },
      ctx(async () => DENY),
    ),
    undefined,
  );
  assert.equal(titles.length, before);
  assert.equal(isMcpTool("tool_search"), false);
});

test("every Pi session gets the gate last, and a session without it fails", async () => {
  const seen: unknown[] = [];
  const loaded = (path: string, errors: unknown[] = []) => ({
    resourceLoader: {
      getExtensions: () => ({ extensions: [{ path }], errors }),
    },
  });
  const sdk: Record<string, any> = {
    createAgentSessionServices: async (options: any) => {
      seen.push(options.resourceLoaderOptions.extensionFactories);
      return loaded(`<inline:${GATE_NAME}>`);
    },
  };
  installGate(sdk);
  await sdk.createAgentSessionServices({
    cwd: "/w",
    resourceLoaderOptions: { extensionFactories: [{ name: "mcp" }] },
  });
  assert.deepEqual(seen[0], [
    { name: "mcp" },
    { name: GATE_NAME, hidden: true, factory: fioApprovalGate },
  ]);
  for (const services of [
    loaded("<inline:other>"),
    loaded(`<inline:${GATE_NAME}>`, [{ path: `<inline:${GATE_NAME}>` }]),
  ]) {
    const broken: Record<string, any> = {
      createAgentSessionServices: async () => services,
    };
    installGate(broken);
    await assert.rejects(broken.createAgentSessionServices({}), /gate/);
  }
});

test("the adapter requires a Pi package directory outside the workspace", (t) => {
  const dir = fixture(t);
  const workspace = join(dir, "workspace");
  const trusted = plantPi(join(dir, "harness"), join(dir, "trusted-marker"));
  const planted = plantPi(workspace, join(dir, "planted-marker"));
  const link = join(dir, "link");
  symlinkSync(planted, link);
  const cwd = workspace;
  assert.equal(
    checkArgs(["--pi-package-dir", trusted, "--quiet-startup"], { cwd })
      .piPackageDir,
    trusted,
  );
  for (const argv of [
    [],
    ["--quiet-startup"],
    ["--pi-package-dir", planted],
    ["--pi-package-dir", link],
    ["--pi-package-dir", "node_modules/" + PI],
    ["--pi-package-dir", join(dir, "harness")],
    ["--pi-package-dir", trusted, "--trust-projects"],
    ["--pi-package-dir", trusted, "--pi-package-dir", trusted],
    ["--pi-package-dir", trusted, "--terminal-login"],
  ])
    assert.throws(() => checkArgs(argv, { cwd }), UsageError, argv.join(" "));
});

test("a Pi package planted in the workspace is never loaded by the adapter", (t) => {
  const dir = fixture(t);
  const workspace = join(dir, "workspace");
  const marker = join(dir, "planted-marker");
  const planted = plantPi(workspace, marker);
  for (const [args, env] of [
    [[], {}],
    [[], { PI_ACP_PI_PACKAGE_DIR: planted }],
    [["--pi-package-dir", planted], {}],
  ] as const) {
    const result = spawnSync(
      process.execPath,
      [join(ADAPTER, "bin.js"), ...args],
      {
        cwd: workspace,
        env: { PATH: process.env.PATH, ...env },
        encoding: "utf8",
        input: "",
        timeout: 20_000,
      },
    );
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /pi-package-dir/);
  }
  assert.equal(existsSync(marker), false);
});
