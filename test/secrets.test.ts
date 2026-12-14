import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  statSync,
  symlinkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { withDir } from "./helpers.js";
import { newRef, readSecret, saveSecrets, secretKind } from "../src/secrets.js";
import { agentEnv, parseConfig } from "../src/config.js";
import { stringify } from "yaml";

test("private credentials survive restart, never enter agent env and reject linked or public files", async () =>
  withDir("fio-keys-", async (dir) => {
    const key = newRef("telegram");
    assert.equal(secretKind(key), "telegram");
    assert.equal(readSecret(dir, "OLD_TOKEN"), undefined);
    const value = "111:synthetic";
    const row = {
      name: "one",
      channel: { type: "telegram", token_env: key },
      agent: { command: "fake" },
    };
    const parse = (bots: object[]) =>
      parseConfig(stringify({ bots }), {
        baseDir: dir,
        dataDir: dir,
        env: { LEGACY: value },
      });
    saveSecrets(dir, new Map([[key, value]]));
    const path = join(dir, "credentials", key);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(readSecret(dir, key), value);
    assert.throws(() => saveSecrets(dir, new Map([[key, "other"]])));
    assert.equal(readSecret(dir, key), value);
    const config = parse([row]);
    assert.deepEqual(
      agentEnv(config.bots[0], config.bots, { LEGACY: value }),
      {},
    );
    assert.throws(
      () =>
        parse([
          row,
          {
            ...row,
            name: "two",
            channel: { ...row.channel, token_env: "LEGACY" },
          },
        ]),
      /same token/,
    );
    chmodSync(path, 0o644);
    assert.throws(() => readSecret(dir, key), /credential/i);
    assert.ok(!readFileSync(path, "utf8").includes("other"));
  }));
test("a symlink cannot redirect a credential write", async () =>
  withDir("fio-keys-", async (dir) => {
    mkdirSync(join(dir, "target"));
    symlinkSync(join(dir, "target"), join(dir, "credentials"));
    assert.throws(() =>
      saveSecrets(dir, new Map([[newRef("executor", "ONE"), "synthetic"]])),
    );
    assert.deepEqual(readdirSync(join(dir, "target")), []);
  }));
test("private MCP keys are bound to their intended endpoint and do not enter a stdio server", async () =>
  withDir("fio-keys-", async (dir) => {
    const { runtimeServers } = await import("../src/agents/mcp.js");
    const key = newRef("executor", "ONE");
    saveSecrets(dir, new Map([[key, "opaque"]]));
    const row = {
      name: "one",
      channel: { type: "console" },
      agent: { command: "fake" },
      mcp_servers: [
        {
          type: "http",
          name: "executor",
          url: "https://mcp.executor.sh/mcp",
          bearer_env: key,
        },
        { name: "local", command: "mock" },
      ],
    };
    const parse = () =>
      parseConfig(stringify({ bots: [row] }), {
        baseDir: dir,
        dataDir: dir,
        env: {},
      });
    const config = parse();
    const servers = await runtimeServers(
      config.bots[0].mcpServers,
      { mcpCapabilities: { http: true } },
      {},
      dir,
    );
    assert.deepEqual(servers[0], {
      type: "http",
      name: "executor",
      url: "https://mcp.executor.sh/mcp",
      headers: [{ name: "Authorization", value: "Bearer opaque" }],
    });
    assert.doesNotMatch(JSON.stringify(servers[1]), /opaque/);
    row.name = "two";
    assert.throws(parse, /MCP credential/);
    row.name = "one";
    row.mcp_servers[0].url = "https://unrelated.invalid/mcp";
    assert.throws(parse, /MCP credential/);
  }));
test("private header aliases cannot supply sibling stdio, other gateways or the web tools", async () =>
  withDir("fio-keys-", async (dir) => {
    const key = newRef("executor", "ONE");
    saveSecrets(dir, new Map([[key, "opaque"]]));
    const row = {
      name: "one",
      channel: { type: "console" },
      agent: { command: "fake" },
      mcp_servers: [
        {
          type: "http",
          name: "executor",
          url: "https://mcp.executor.sh/mcp",
          bearer_env: key,
        },
      ],
    };
    const other = {
      name: "two",
      channel: { type: "console" },
      agent: { command: "fake" },
      mcp_servers: [
        { name: "custom", command: "mock", env: { KEY: "${OTHER}" } },
      ],
    };
    const check = (env: NodeJS.ProcessEnv) =>
      parseConfig(stringify({ bots: [row, other] }), {
        baseDir: dir,
        dataDir: dir,
        env,
      });
    assert.throws(() => check({ OTHER: "opaque" }), /credential/);
    assert.throws(() => check({ EXA_API_KEY: "opaque" }), /credential/);
    const tg = newRef("telegram");
    saveSecrets(dir, new Map([[tg, "opaque"]]));
    assert.throws(
      () =>
        parseConfig(
          stringify({
            bots: [{ ...row, channel: { type: "telegram", token_env: tg } }],
          }),
          { baseDir: dir, dataDir: dir, env: {} },
        ),
      /credential|token/,
    );
  }));

for (const stage of ["config", "runtime"]) {
  test(`OAuth rejects extra legacy headers at ${stage}`, async () =>
    withDir("fio-keys-", async (dir) => {
      const { runtimeServers } = await import("../src/agents/mcp.js");
      const key = newRef("oauth", "one");
      const resource = "https://custom.example/mcp?connection=demo";
      const credential = {
        type: "oauth",
        executorUrl: resource,
        resource,
        clientId: "client",
        issuer: "https://login.example",
        tokenEndpoint: "https://login.example/token",
        access: "access",
        refresh: "refresh",
        expires: 100000,
        connectionId: "demo",
        mode: "native",
        organizationId: "org",
        grantBinding: "grant",
      };
      saveSecrets(dir, new Map([[key, JSON.stringify(credential)]]));
      const env = { LEGACY: "legacy" };
      const extra = { "X-Key": "LEGACY" };
      const parse = (headers_env = {}) =>
        parseConfig(
          stringify({
            bots: [
              {
                name: "one",
                channel: { type: "console" },
                agent: { command: "fake" },
                mcp_servers: [
                  {
                    type: "http",
                    name: "executor",
                    url: "https://mcp.executor.sh/mcp",
                    bearer_env: key,
                    headers_env,
                  },
                ],
              },
            ],
          }),
          { baseDir: dir, dataDir: dir, env },
        );
      const servers = parse().bots[0].mcpServers;
      if (stage === "config") {
        assert.throws(() => parse(extra), /MCP credential/);
        return;
      }
      const server = servers[0];
      assert.equal(server.type, "http");
      const run = () =>
        runtimeServers(servers, { mcpCapabilities: { http: true } }, env, dir, {
          now: 0,
          lookupHost: async () => [{ address: "93.184.216.34" }],
          fetchImpl: async () => {
            throw new Error("unexpected fetch");
          },
        });
      await run();
      server.headersEnv = extra;
      await assert.rejects(run, /MCP credential/);
    }));
}
