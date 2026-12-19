import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { stringify } from "yaml";
import { parseConfig } from "../src/config.js";
import {
  readSkill,
  skillIndex,
  skillReadiness,
  skillsRoot,
  validSkillName,
} from "../src/skills.js";
import {
  fakeBot,
  harness,
  prompts,
  promptText,
  readAgentLog,
  withDir,
} from "./helpers.js";

const body = "# Release checklist\n\nMarkdown body marker.\n";

function save(root: string, name: string, content: string | Buffer) {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, "SKILL.md"), content);
}

function markdown(name: string, description: string, extra = "") {
  return `---\nname: ${name}\ndescription: ${description}\n${extra}---\n${body}`;
}

test("skills config defaults off, only accepts directory names, and reserves fio-skills", () => {
  const parsed = (settings: Record<string, unknown>) =>
    parseConfig(
      stringify({
        bots: [
          {
            name: "writer",
            teams: ["ops"],
            agent: { command: process.execPath },
            ...settings,
          },
        ],
      }),
      { baseDir: "/srv/fio", env: { FIO_DATA_DIR: "state" } },
    ).bots[0];
  assert.equal(parsed({}).skills, undefined);
  assert.deepEqual(parsed({ skills: { catalog: ["release-notes"] } }).skills, {
    enabled: false,
    root: "/srv/fio/state/skills",
    catalog: ["release-notes"],
  });
  for (const name of [
    "../private",
    "A",
    "-a",
    "a-",
    "a--b",
    "with space",
    "a\n",
    "a".repeat(65),
  ]) {
    assert.equal(validSkillName(name), false, name);
    assert.throws(
      () => parsed({ skills: { enabled: true, catalog: [name] } }),
      /\.skills\.catalog/,
    );
  }
  assert.equal(validSkillName("a".repeat(64)), true);
  assert.throws(
    () =>
      parsed({ mcp_servers: [{ name: "fio-skills", command: "/bin/true" }] }),
    /reserved/,
  );
});

test("catalog indexes only portable frontmatter, excludes ambiguous or linked entries, and validates the body on read", () =>
  withDir("fio-skill-catalog-", async (dir) => {
    const root = skillsRoot(dir);
    save(
      root,
      "release-notes",
      "\ufeff" +
        markdown(
          "release-notes",
          ">\n  Draft\n  notes.",
          "license: MIT\n",
        ).replace(/\n/g, "\r\n"),
    );
    save(root, "mismatch", markdown("other", "Other"));
    save(
      root,
      "no-metadata",
      "no header\n---\nname: no-metadata\ndescription: No\n---\n",
    );
    save(root, "bad-name", markdown("bad--name", "No"));
    save(root, "bad-yaml", "---\nname: [\n---\n");
    save(root, "no-description", "---\nname: no-description\n---\n");
    save(
      root,
      "long-description",
      markdown("long-description", "x".repeat(1025)),
    );
    save(root, "duplicate", markdown("duplicate", "Duplicate"));
    save(
      root,
      "bad-body",
      Buffer.concat([
        Buffer.from("---\nname: bad-body\ndescription: Good header\n---\n"),
        Buffer.from([0xc3, 0x28]),
      ]),
    );
    save(dir, "linked-dir", markdown("linked-dir", "Outside"));
    symlinkSync(join(dir, "linked-dir"), join(root, "linked-dir"), "dir");
    mkdirSync(join(root, "linked-file"));
    symlinkSync(
      join(dir, "linked-dir", "SKILL.md"),
      join(root, "linked-file", "SKILL.md"),
    );
    const config = {
      root,
      enabled: true,
      catalog: [
        "release-notes",
        "missing",
        "mismatch",
        "no-metadata",
        "bad-name",
        "bad-yaml",
        "no-description",
        "long-description",
        "duplicate",
        "duplicate",
        "bad-body",
        "linked-dir",
        "linked-file",
      ],
    };
    assert.deepEqual(skillIndex(config), [
      { name: "release-notes", description: "Draft notes." },
      { name: "bad-body", description: "Good header" },
    ]);
    assert.equal(
      readSkill(config, "release-notes"),
      body.replace(/\n/g, "\r\n"),
    );
    assert.throws(() => readSkill(config, "bad-body"), /UTF-8/);
    assert.throws(() => readSkill(config, "duplicate"), /not available/);
    assert.throws(() => readSkill(config, "../linked-dir"), /Usage/);
    assert.throws(() => readSkill(config, "linked-dir"), /not a link/);
    assert.throws(() => readSkill(config, "linked-file"), /not a link/);
    const issues = Object.fromEntries(
      skillReadiness(config, {}, dir).entries.map(({ name, issues }) => [
        name,
        issues.join(" "),
      ]),
    );
    assert.match(issues.missing, /Install this skill/);
    assert.match(issues.mismatch, /match the skill directory/);
    assert.match(issues["no-metadata"], /at the top/);
    assert.match(issues["bad-name"], /lowercase/);
    assert.match(issues["bad-yaml"], /Fix the YAML/);
    assert.match(issues["no-description"], /description/);
    assert.match(issues["long-description"], /1024/);
    assert.match(issues.duplicate, /duplicate catalog entries/);
    assert.deepEqual(skillIndex({ ...config, enabled: false }), []);
    assert.throws(
      () => readSkill({ ...config, enabled: false }, "release-notes"),
      /disabled/,
    );
  }));

test("slash skill reads stay out of agent turns; prompts and scoped stdio MCP expose only the catalog until read", () =>
  withDir("fio-skill-relay-", async (dir) => {
    const root = skillsRoot(dir);
    save(
      root,
      "release-notes",
      markdown(
        "release-notes",
        "Draft release notes.",
        "metadata:\n  private: not-in-index\n",
      ),
    );
    save(root, "other-bot", markdown("other-bot", "Unconfigured skill"));
    const h = await harness(
      dir,
      fakeBot(dir, {
        skills: { enabled: true, root, catalog: ["release-notes"] },
      }),
    );
    const client = new Client({ name: "skill-test", version: "1" });
    try {
      await h.channel.push("/skill@fio_bot");
      assert.equal(
        (await h.channel.waitFor(/Local skills:/)).text,
        "Local skills:\nrelease-notes — Draft release notes.",
      );
      await h.channel.push("/skill release-notes");
      assert.equal(
        (await h.channel.waitFor(/Markdown body marker/)).text,
        body,
      );
      await h.channel.push("/skill other-bot");
      await h.channel.waitFor(/not available/);
      assert.deepEqual(prompts(dir), []);

      await h.channel.push("Help draft notes");
      await h.relay.idle();
      const prompt = promptText(prompts(dir).at(-1)!);
      assert.match(
        prompt,
        /"name":"release-notes","description":"Draft release notes\."/,
      );
      assert.doesNotMatch(
        prompt,
        /Markdown body marker|not-in-index|other-bot/,
      );
      const session = readAgentLog(dir).find(
        (line) => line.method === "session/new",
      )!;
      const servers = session.params.mcpServers as {
        name: string;
        command: string;
        args: string[];
      }[];
      const spec = servers.find(({ name }) => name === "fio-skills")!;
      assert.ok(spec);
      await client.connect(
        new StdioClientTransport({ command: spec.command, args: spec.args }),
      );
      assert.deepEqual(
        (await client.listTools()).tools.map(({ name, annotations }) => [
          name,
          annotations?.readOnlyHint,
        ]),
        [
          ["skill_list", true],
          ["skill_read", true],
        ],
      );
      assert.deepEqual(
        (await client.callTool({ name: "skill_list" })).content,
        [
          {
            type: "text",
            text: '[{"name":"release-notes","description":"Draft release notes."}]',
          },
        ],
      );
      const read = (name: string) =>
        client.callTool({ name: "skill_read", arguments: { name } });
      assert.deepEqual((await read("release-notes")).content, [
        { type: "text", text: body },
      ]);
      assert.equal((await read("other-bot")).isError, true);
      assert.equal((await read("../release-notes")).isError, true);
    } finally {
      await client.close();
      await h.close();
    }
  }));
