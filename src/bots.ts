import { setTimeout as delay } from "node:timers/promises";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, resolve, sep } from "node:path";
import { isMap, isSeq, type YAMLMap, type Document } from "yaml";
import {
  ATTACHMENT_URL_KEYS,
  CHANNEL_KEYS,
  ENV_NAME,
  ENV_REF_NAME,
  SECRET_NAME,
  inspectConfig,
  parseConfigDocument,
  storage,
  type BotConfig,
} from "./config.js";
import { parseState } from "./channels/whatsapp-agent.js";
import { webMenu } from "./web/setup.js";
import { requestRestart, RestartUnknown } from "./restart.js";
import {
  harnessChanged,
  HarnessSwitchError,
  prepareSetupSwitch,
} from "./harness-switch.js";
import { readSecret, saveSecrets, secretKind } from "./secrets.js";
import { publish, rejectAliases } from "./manage.js";
import { publishFirst } from "./setup.js";
import { guidedSetup } from "./setup-root.js";
import { sameTelegramBot, type Ask, type Status } from "./wizard.js";

async function settings(ask: Ask, bot: YAMLMap, editing: boolean) {
  const type = bot.getIn(["channel", "type"]);
  if (type !== "telegram" && type !== "whatsapp_agent")
    throw new Error("Choose telegram or whatsapp_agent.");
  const token = await ask(
    "Channel token environment variable name (never the value)",
  );
  if (token || !editing) {
    if (!ENV_NAME.test(token))
      throw new Error("Expected an environment variable name.");
    bot.setIn(["channel", "token_env"], token);
  }
  const telegram = type === "telegram";
  const input = await ask(
    telegram
      ? "Telegram user IDs (comma-separated, empty list denies everyone)"
      : "WhatsApp user:<id> entries (comma-separated, empty list uses saved owner or pairs with first sender)",
  );
  if (input || !editing) {
    const ids = input === "-" ? [] : input.split(/[,\s]+/).filter(Boolean);
    if (input && input !== "-" && !ids.length)
      throw new Error("Enter a user ID or use - to clear the allowlist.");
    if (
      telegram &&
      ids.some(
        (id) =>
          !/^\d+$/.test(id) ||
          Number(id) < 1 ||
          !Number.isSafeInteger(Number(id)),
      )
    )
      throw new Error("Enter positive numeric Telegram user IDs.");
    bot.setIn(
      ["channel", telegram ? "allowed_user_ids" : "allowed_users"],
      telegram ? ids.map(Number) : ids,
    );
  }
  const timezone = await ask(
    "IANA timezone",
    editing ? undefined : String(bot.get("timezone") ?? "UTC"),
  );
  if (timezone) bot.set("timezone", timezone);
  return { type, token } as const;
}

function filterChannelCopy(map: unknown, allowed: readonly string[]) {
  if (!isMap(map)) return;
  map.items = map.items.filter(({ key }) => {
    if (allowed.includes(String(key))) return true;
    if (SECRET_NAME.test(String(key)))
      throw new Error("Remove literal channel secrets before duplicating.");
    return false;
  });
}

function resetStorage(bot: YAMLMap) {
  bot.delete("enabled");
  bot.delete("memory_dir");
  bot.deleteIn(["agent", "cwd"]);
}

function filterCopy(bot: YAMLMap, type: keyof typeof CHANNEL_KEYS) {
  filterChannelCopy(bot.get("channel"), CHANNEL_KEYS[type]);
  filterChannelCopy(
    bot.getIn(["channel", "attachment_urls"]),
    ATTACHMENT_URL_KEYS,
  );
}

async function newBot(doc: Document, ask: Ask, source?: YAMLMap) {
  const name = await ask("New bot name");
  const bot =
    source?.clone() ??
    doc.createNode({
      channel: { type: await ask("Channel (telegram, whatsapp_agent)") },
      agent: {},
    });
  if (!isMap(bot)) throw new Error("Expected a bot map.");
  bot.setIn(["name"], name);
  resetStorage(bot);
  const { type } = await settings(ask, bot, false);
  if (!source)
    bot.setIn(["agent", "command"], await ask("Installed ACP executable"));
  const cwd = await ask("Workspace (empty uses the bot's own directory)");
  if (cwd) bot.setIn(["agent", "cwd"], cwd);
  if (source) {
    filterCopy(bot, type);
    // A piped duplicate retains custom MCP definitions, but a new bot
    // must opt into its own managed credentials.
    const servers = bot.get("mcp_servers");
    if (isSeq(servers))
      servers.items = servers.items.filter((item) => {
        if (!isMap(item)) return true;
        const headers = item.get("headers_env");
        const refs = [
          item.get("bearer_env"),
          ...(isMap(headers)
            ? headers.items.map(({ key }) => headers.get(key))
            : []),
        ];
        return !refs.some((ref) => typeof ref === "string" && secretKind(ref));
      });
  }
  return bot;
}

// A manually deleted YAML entry may still own data. Never open Store here:
// startup would migrate the database and recover pending deliveries.
export function requireFreshBot(bot: BotConfig, dataDir: string) {
  const root = join(dataDir, "bots", bot.name);
  for (const path of [root, bot.agent.cwd, bot.memoryDir]) {
    if (existsSync(path) && readdirSync(path).length)
      throw new Error("Use a fresh workspace and bot data directory.");
  }
  const file = join(dataDir, "fio.sqlite");
  if (!existsSync(file)) return;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (
      db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='kv'")
        .get() &&
      db
        .prepare("SELECT 1 FROM kv WHERE key=? COLLATE NOCASE")
        .get(`telegram:offset:${bot.name}`)
    )
      throw new Error("This name already has stored history.");
    const tables = db.prepare(`
      SELECT t.name FROM sqlite_schema AS t
      WHERE t.type='table' AND EXISTS (
        SELECT 1 FROM pragma_table_info(t.name) WHERE name='bot'
      )`);
    for (const { name } of tables.all()) {
      if (typeof name !== "string" || !/^\w+$/.test(name)) continue;
      if (
        db
          .prepare(`SELECT 1 FROM "${name}" WHERE bot=? COLLATE NOCASE LIMIT 1`)
          .get(bot.name)
      )
        throw new Error("This name already has stored history.");
    }
  } finally {
    db.close();
  }
}

export function requireNoSavedOwner(bot: BotConfig, dataDir: string) {
  const file = join(dataDir, "bots", bot.name, "whatsapp-agent", "state.json");
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return;
  const state = info.isFile() && parseState(readFileSync(file, "utf8"));
  if (!state)
    throw new Error("Cannot verify the saved WhatsApp pairing state.");
  if (state.owner !== undefined)
    throw new Error(
      "Clearing the allowlist could restore a saved WhatsApp owner. Specify allowed users explicitly.",
    );
}

export function reserveTokens(doc: Document, bot: BotConfig, next?: string) {
  for (const name of [bot.channel.tokenEnv, bot.invalidTokenEnv]) {
    if (!name || name === next || !ENV_REF_NAME.test(name)) continue;
    const reserved = doc.get("reserved_token_envs");
    if (!isSeq(reserved))
      doc.set("reserved_token_envs", doc.createNode([name]));
    else if (!reserved.items.some((_, i) => reserved.get(i) === name))
      reserved.add(name);
  }
}

function noInstance(error: unknown) {
  const code = (error as NodeJS.ErrnoException).code;
  return (
    code === "ENOENT" ||
    code === "ECONNREFUSED" ||
    (error instanceof Error &&
      error.message === "Restart authentication file missing.")
  );
}

/** Restart the matching Fio, rolling back a harness switch it rejects. */
export async function restartFio(
  file: string,
  dataDir: string,
  signal?: AbortSignal,
  switchCommit?: Awaited<ReturnType<typeof prepareSetupSwitch>>,
  previousText?: string,
  candidateText?: string,
) {
  {
    try {
      // Docker polls for the first YAML every two seconds. Retry only
      // pre-connect failures; never replay a rejected or uncertain reload.
      const firstSave =
        previousText === undefined && candidateText !== undefined;
      const deadline = performance.now() + 5000;
      for (;;) {
        try {
          await requestRestart(file, dataDir);
          break;
        } catch (error) {
          if (!firstSave || !noInstance(error) || performance.now() >= deadline)
            throw error;
          await delay(200, undefined, { signal });
        }
      }
    } catch (error) {
      if (
        switchCommit &&
        previousText !== undefined &&
        candidateText !== undefined
      ) {
        if (!noInstance(error)) {
          if (error instanceof RestartUnknown)
            throw new HarnessSwitchError(
              `Saved the switch to ${switchCommit.handle}, but the running Fio did not confirm the restart. Outcome unknown: check the Fio logs before retrying.`,
            );
          try {
            publish(file, candidateText, previousText, undefined, false);
          } catch {
            throw new HarnessSwitchError(
              "Harness switch failed to apply, and the configuration could not be restored automatically. Check fio.yaml and its latest backup.",
            );
          }
          throw new HarnessSwitchError(
            "Harness switch failed to apply. The previous configuration was restored and no message was replayed.",
          );
        }
      }
      throw new Error(
        "Restart could not be confirmed. Saved changes remain on disk. Check the matching fio run and its logs.",
      );
    }
    console.log("Fio restarted.");
  }
}

/** Retire a saved bot in the draft: its data stays and its name stays reserved. */
export function retireBot(
  doc: Document,
  index: number,
  bot: BotConfig,
  dataDir: string,
  implicitName: (index: number) => string,
) {
  const entry = { name: bot.name, paths: storage(bot, dataDir) };
  // Resolve the shared root exactly like retired paths, even before startup.
  const [, root] = storage(
    { ...bot, memoryDir: join(dataDir, "bots") },
    dataDir,
  );
  if (
    entry.paths.some(
      (path) => path === root || root.startsWith(join(path, sep)),
    )
  )
    throw new Error(
      "Retiring these paths would reserve the shared bot data directory and block all future bots. Disable this bot or move it to a dedicated workspace first.",
    );
  const bots = doc.get("bots");
  if (!isSeq(bots)) throw new Error("Expected YAML with a bots list.");
  // Pin implicit names before removing a row changes their indices.
  for (const [i, item] of bots.items.entries())
    if (isMap(item) && item.get("name") == null)
      item.set("name", implicitName(i));
  bots.delete(index);
  if (!doc.has("retired_bots")) doc.set("retired_bots", doc.createNode([]));
  doc.addIn(["retired_bots"], doc.createNode(entry));
  reserveTokens(doc, bot);
}

export async function administer(
  file: string,
  ask: Ask,
  read?: Parameters<typeof webMenu>[2],
  signal?: AbortSignal,
  discardPaste?: () => Promise<void>,
) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error("Use a regular config file.");
  const options = {
    baseDir: dirname(file),
    configFile: file,
    env: process.env,
    editing: true,
  };
  let original = stat ? readFileSync(file, "utf8") : undefined;
  const inspect = (text: string | undefined): Status =>
    text === undefined
      ? {
          configFile: file,
          reservedPaths: [],
          mcpPrivateHosts: [],
          bots: [],
          errors: [],
          dataDir: resolve(options.baseDir, options.env.FIO_DATA_DIR ?? "data"),
        }
      : inspectConfig(text, options);
  if (read) {
    const doc = parseConfigDocument(original ?? "bots: []");
    if (doc.errors.length || !isSeq(doc.get("bots")))
      throw new Error("Expected YAML with a bots list.");
    return guidedSetup(
      file,
      { ask, read, signal, discardPaste },
      original,
      options,
      inspect(original),
    );
  }
  for (;;) {
    const doc = parseConfigDocument(original ?? "bots: []");
    const bots = doc.get("bots");
    if (doc.errors.length || !isSeq(bots))
      throw new Error("Expected YAML with a bots list.");
    if (original === undefined) bots.flow = false;
    const before = inspect(original);
    const pending = new Map<string, string>();
    const value = (ref: string) =>
      pending.get(ref) ??
      readSecret(before.dataDir, ref) ??
      options.env[ref]?.trim();
    function verifyKey(bot: BotConfig, oldName: string, newName: string) {
      const key = value(oldName);
      if (!key || key !== value(newName)) requireFreshBot(bot, before.dataDir);
    }
    let action = (
      await ask(
        "Bot action (list, add, edit, duplicate, disable, enable, remove, quit)",
      )
    ).toLowerCase();
    if (action === "quit") return;
    if (action === "list") {
      if (!before.bots.length) console.log("No configured bots.");
      for (const [index, bot] of before.bots.entries()) {
        console.log(
          bot.name,
          bot.channel.type,
          bot.enabled ? "enabled" : "disabled",
          bot.channel.type === "console" ? "" : bot.channel.tokenEnv,
          bot.timezone ?? "process timezone",
          bot.agent.cwd,
          before.errors[index].length ? "(invalid)" : "",
        );
      }
      continue;
    }
    const unchanged = doc.toString();
    let next: string;
    let switchCommit:
      Awaited<ReturnType<typeof prepareSetupSwitch>> | undefined;
    try {
      rejectAliases(doc);
      let source: YAMLMap | undefined;
      let removedIndex: number | undefined;
      let previousUsers: unknown;
      if (action !== "add") {
        if (
          !["edit", "duplicate", "enable", "disable", "remove"].includes(action)
        )
          throw new Error("Unknown bot action.");
        const name = await ask("Existing bot name");
        const item = bots.items.find(
          (bot, index) => isMap(bot) && before.bots[index].name === name,
        );
        if (!isMap(item)) throw new Error("No such bot.");
        source = item;
      }
      if (!source || action === "duplicate")
        bots.add(await newBot(doc, ask, source));
      else if (action === "edit") {
        console.log(
          "Leave blank to keep each setting. Use - to clear the allowlist.",
        );
        // Validation normalizes malformed allowlists to an empty list.
        previousUsers = source.getIn(["channel", "allowed_users"]);
        const edited = await settings(ask, source, true);
        if (edited.token) {
          const { token } = edited;
          const bot = before.bots[bots.items.indexOf(source)];
          const previous = bot.invalidTokenEnv ?? bot.channel.tokenEnv;
          if (
            source.getIn(["channel", "type"]) !== bot.channel.type &&
            bot.channel.type !== "console"
          )
            requireFreshBot(bot, before.dataDir);
          else if (bot.channel.type === "telegram" && previous !== token) {
            if (
              !previous ||
              !sameTelegramBot(previous, token, {
                [previous]: value(previous),
                [token]: value(token),
              })
            )
              throw new Error(
                "Cannot verify the same Telegram bot identity. Set both token variables or add a new bot.",
              );
          }
          reserveTokens(doc, bot, token);
        }
      } else if (action !== "remove")
        source.set("enabled", action === "enable");
      if (action === "remove" && source) {
        const index = bots.items.indexOf(source);
        const bot = before.bots[index];
        if (
          (await ask(
            `Retain all data and permanently retire ${bot.name}? Type its name to confirm`,
          )) !== bot.name
        ) {
          console.log("Removal cancelled.");
          continue;
        }
        retireBot(doc, index, bot, before.dataDir, (i) => before.bots[i].name);
        removedIndex = index;
      }
      next = doc.toString();
      if (next === unchanged) continue;
      const config = inspectConfig(next, { ...options, pending });
      const creating = action === "add" || action === "duplicate";
      const changed = creating
        ? bots.items.length - 1
        : bots.items.indexOf(source);
      // Compare diagnostics in the original numbering, including references to siblings.
      const originalIndex = (index: number) =>
        removedIndex !== undefined && index >= removedIndex ? index + 1 : index;
      const originalIssue = (issue: string) =>
        issue.replace(
          /bots\[(\d+)\]/g,
          (_, i) => `bots[${originalIndex(Number(i))}]`,
        );
      // A broken sibling must not prevent a repair. Reject new errors on
      // any row, and require the edited or enabled bot itself to be valid.
      for (const [index, issues] of config.errors.entries()) {
        if (!issues.length) continue;
        const previous = before.errors[originalIndex(index)];
        // Only runtime validation recognizes legacy Telegram project roots.
        // Keep every other setup check, including channel token isolation.
        if (
          action === "enable" &&
          index === changed &&
          config.bots[index].channel.type === "telegram" &&
          issues.length === 1 &&
          issues[0] ===
            `bots[${index}] workspace overlaps its memory or channel state` &&
          previous.includes(issues[0]) &&
          !inspectConfig(next, { ...options, editing: false }).errors[index]
            .length
        )
          continue;
        if (
          (index === changed && action !== "disable") ||
          issues.some((issue) => !previous?.includes(originalIssue(issue)))
        )
          throw new Error(issues.join("\n"));
      }
      if (creating) requireFreshBot(config.bots.at(-1)!, config.dataDir);
      if (action === "edit") {
        const previous = before.bots[changed];
        const bot = config.bots[changed];
        if (
          previous.channel.type === "whatsapp_agent" &&
          bot.channel.type === "whatsapp_agent"
        ) {
          const oldName = previous.invalidTokenEnv ?? previous.channel.tokenEnv;
          const newName = bot.channel.tokenEnv;
          if (oldName !== newName) verifyKey(bot, oldName, newName);
          if (
            previousUsers != null &&
            (!isSeq(previousUsers) || previousUsers.items.length > 0) &&
            !bot.channel.allowedUsers.length
          )
            requireNoSavedOwner(bot, config.dataDir);
        }
        if (harnessChanged(previous, bot, config.dataDir)) {
          if (pending.size > 0)
            throw new HarnessSwitchError(
              "Save gateway or MCP credential changes separately before switching this bot's harness. Nothing was changed.",
            );
          switchCommit = await prepareSetupSwitch({
            configFile: file,
            before: previous,
            after: bot,
            explicitChoices: false,
            bots: config.bots,
            dataDir: config.dataDir,
            mcpPrivateHosts: config.mcpPrivateHosts,
            reservedPaths: config.reservedPaths,
            env: options.env,
          });
          if (switchCommit.defaultsCleared) {
            const path = ["bots", changed, "agent"];
            doc.deleteIn([...path, "model"]);
            doc.deleteIn([...path, "effort"]);
            next = doc.toString();
            const rechecked = inspectConfig(next, options);
            if (rechecked.errors[changed]?.length)
              throw new Error(rechecked.errors[changed].join("\n"));
          }
          switchCommit.saveOutgoing();
        }
      }
    } catch (error) {
      switchCommit?.release();
      signal?.throwIfAborted();
      console.error(
        error instanceof Error ? error.message : "Invalid bot settings.",
      );
      continue;
    }
    try {
      const commit = (replace: () => void) =>
        saveSecrets(before.dataDir, pending, replace);
      if (original === undefined) {
        publishFirst(file, next, commit);
        console.log("Configuration saved.");
      } else publish(file, original, next, commit);
      if (switchCommit) console.log(switchCommit.summary);
      original = next;
    } finally {
      switchCommit?.release();
    }
  }
}
