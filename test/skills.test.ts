import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { stringify } from "yaml";
import { parseConfig } from "../src/config.js";
import { procedureSpans } from "../src/memory/procedure.js";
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
  assert.equal(
    parsed({ skills: { enabled: true, procedure_promotion: true } }).skills
      ?.procedurePromotion,
    true,
  );
  assert.throws(
    () => parsed({ skills: { procedure_promotion: "true" } }),
    /\.skills\.procedure_promotion/,
  );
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

test("only the owner can confirm an active procedure; private and shared skills reach the correct chat and MCP catalog", () =>
  withDir("fio-skill-promotion-", async (dir) => {
    const root = skillsRoot(dir);
    const bot = fakeBot(dir, {
      channel: {
        type: "telegram",
        tokenEnv: "BOT_TOKEN",
        allowedUserIds: [42],
      },
      skills: { enabled: true, root, catalog: [], procedurePromotion: true },
    });
    const h = await harness(dir, bot);
    const clients: Client[] = [];
    const trigger = "Release ritual";
    const step = "Start with the release checklist.";
    const text = `${trigger}. ${step}`;
    const seed = (source: number) => {
      h.store.run(
        "INSERT OR IGNORE INTO memory_owners(bot,channel,chat_id,sender_id) VALUES('test','telegram','42','42')",
      );
      h.store.run(
        `INSERT INTO memory_facts(owner,source,kind,topic,text,meta)
         SELECT id,?,'procedure',?,?,? FROM memory_owners WHERE bot='test' AND chat_id='42'`,
        source,
        "lineage-" + source,
        text,
        JSON.stringify(
          procedureSpans(
            text,
            [0, trigger.length],
            [[text.indexOf(step), text.length]],
          ),
        ),
      );
    };
    const push = async (text: string, chatId = "42", senderId = "42") => {
      const index = h.channel.sent.length;
      await h.relay.receive({
        channel: "telegram",
        chatId,
        senderId,
        text,
        messageId: String(index + 100),
      });
      await h.relay.idle();
      return h.channel.sent[index]?.text ?? "";
    };
    const preview = async (id: number, scope: string) => {
      const draft = await push(`/skill promote #${id} ${scope}`);
      const confirm = /\/skill promote confirm [\da-f]{16}/.exec(draft)?.[0];
      assert.ok(confirm, draft);
      return { draft, confirm };
    };
    try {
      for (const source of [11, 12, 13, 14, 15]) seed(source);
      bot.skills!.procedurePromotion = false;
      assert.match(await push("/skill promote #11 private"), /disabled/);
      assert.ok(!existsSync(root));
      bot.skills!.procedurePromotion = true;
      assert.match(
        await push("/skill promote #11 shared", "-100123"),
        /owner's private chat/,
      );
      assert.match(
        await push("/skill promote confirm 1234"),
        /No valid promotion preview/,
      );
      const { draft, confirm } = await preview(11, "private");
      assert.match(draft, /Preview only — learned procedure #11/);
      assert.match(draft, /\+\+\+ procedure-11\/SKILL\.md/);
      assert.match(draft, /\+1\. Start with the release checklist\./);
      assert.match(draft, /\+  fio-scope: private/);
      assert.ok(!existsSync(root));
      assert.match(await push(confirm, "-100123"), /owner's private chat/);
      assert.ok(!existsSync(root));
      assert.match(
        await push(confirm.replace(/[\da-f]{16}$/, "bad")),
        /does not match/,
      );
      assert.match(await push(confirm), /Promoted procedure-11/);
      assert.match(await push(confirm), /No valid promotion preview/);
      assert.match(
        await push("/skill procedure-11"),
        /Start with the release checklist/,
      );
      assert.match(
        await push("/skill procedure-11", "-100123"),
        /not available/,
      );

      const stale = await preview(12, "shared");
      h.store.run("UPDATE memory_facts SET active=0 WHERE source=12");
      assert.match(await push(stale.confirm), /no longer available/);
      const expired = await preview(13, "shared");
      h.clock.now += 5 * 60_000;
      assert.match(await push(expired.confirm), /No valid promotion preview/);
      const cancelled = await preview(14, "shared");
      assert.match(await push("/skill promote cancel"), /cancelled/);
      assert.match(await push(cancelled.confirm), /No valid promotion preview/);
      const shared = await preview(15, "shared");
      assert.match(shared.draft, /Shared on this bot/);
      assert.match(await push(shared.confirm), /Promoted procedure-15/);
      assert.match(
        await push("/skill procedure-15", "-100123"),
        /Start with the release checklist/,
      );
      const file = join(
        root,
        ".promoted",
        "test",
        "shared",
        "procedure-15",
        "SKILL.md",
      );
      const saved = readFileSync(file, "utf8");
      assert.match(saved, /fio-source: "#15"/);
      assert.match(saved, /fio-bot: test/);
      assert.match(saved, /fio-scope: shared/);
      assert.match(
        await push("/skill promote #15 private"),
        /never overwrites/,
      );
      assert.equal(readFileSync(file, "utf8"), saved);
      assert.deepEqual(prompts(dir), []);

      await push("Plan releases");
      await push("Plan releases", "-100123");
      const [ownerPrompt, groupPrompt] = prompts(dir).map(promptText);
      assert.match(ownerPrompt!, /procedure-11/);
      assert.match(ownerPrompt!, /procedure-15/);
      assert.doesNotMatch(groupPrompt!, /procedure-11/);
      assert.match(groupPrompt!, /procedure-15/);
      const sessions = readAgentLog(dir).filter(
        (line) => line.method === "session/new",
      );
      for (const [index, session] of sessions.entries()) {
        const servers = session.params.mcpServers as {
          name: string;
          command: string;
          args: string[];
        }[];
        const spec = servers.find(({ name }) => name === "fio-skills")!;
        const client = new Client({ name: "promotion-test", version: "1" });
        clients.push(client);
        await client.connect(
          new StdioClientTransport({ command: spec.command, args: spec.args }),
        );
        const read = (name: string) =>
          client.callTool({ name: "skill_read", arguments: { name } });
        assert.equal(
          (await read("procedure-11")).isError === true,
          index !== 0,
        );
        assert.notEqual((await read("procedure-15")).isError, true);
      }
      assert.equal(sessions.length, 2);

      const other = await harness(dir, { ...bot, name: "other" });
      try {
        await other.channel.push("/skill");
        await other.channel.waitFor(/No available skills/);
      } finally {
        await other.close();
      }
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      await h.close();
    }
  }));
