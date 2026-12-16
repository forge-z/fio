// Sectioned setup: sections stage drafts, and only root s applies them once.
import { existsSync } from "node:fs";
import { isMap, isSeq, type Document, type YAMLMap } from "yaml";
import {
  inspectConfig,
  parseConfigDocument,
  type BotConfig,
  type ParseOptions,
} from "./config.js";
import {
  harnessChanged,
  HarnessSwitchError,
  prepareSetupSwitch,
} from "./harness-switch.js";
import { publish, rejectAliases } from "./manage.js";
import { harnessDraft, profileMenu, type HarnessDraft } from "./profiles.js";
import { prepareUninstall, profileInUse } from "./harness-uninstall.js";
import { readSecret, saveSecrets } from "./secrets.js";
import { publishFirst } from "./setup.js";
import { ROOT_MENU, SECTION_END, sectionAction } from "./setup-menu.js";
import { readWeb, saveWeb } from "./web/config.js";
import { checkWebPath, webMenu, type WebSettings } from "./web/setup.js";
import {
  editBot,
  GATEWAY_LABELS,
  sameTelegramBot,
  type Input,
  type Status,
} from "./wizard.js";
import {
  requireFreshBot,
  requireNoSavedOwner,
  reserveTokens,
  restartFio,
  retireBot,
} from "./bots.js";

type Switch = Awaited<ReturnType<typeof prepareSetupSwitch>>;
const message = (error: unknown) =>
  error instanceof Error && error.message ? error.message : "Invalid settings.";

export async function guidedSetup(
  file: string,
  io: Input,
  original: string | undefined,
  options: ParseOptions & { env: NodeJS.ProcessEnv },
  before: Status,
) {
  const parse = parseConfigDocument;
  const originalDoc = parse(original ?? "bots: []");
  // The bots draft: a document, each row's saved index, and staged secrets.
  let doc = originalDoc.clone();
  const seq = (d: Document) => {
    const bots = d.get("bots");
    if (!isSeq(bots)) throw new Error("Expected YAML with a bots list.");
    return bots;
  };
  if (original === undefined) seq(doc).flow = false;
  const unchanged = doc.toString();
  let origin: Array<number | undefined> = before.bots.map((_, i) => i);
  let pending = new Map<string, string>();
  let explicit = new Map<number, boolean>();
  let harnesses: HarnessDraft | undefined;
  let web: { initial: WebSettings; draft: WebSettings } | undefined;

  // Files already published this session that still need a restart.
  const written: string[] = [];
  // Credentials of discarded drafts are not a change.
  const botsChanged = () => {
    const text = doc.toString();
    return (
      text !== unchanged ||
      [...pending.keys()].some((ref) => text.includes(ref))
    );
  };
  const webChanged = () =>
    !!web && JSON.stringify(web.draft) !== JSON.stringify(web.initial);
  const preview = (d: Document, secrets = pending): Status =>
    seq(d).items.length
      ? inspectConfig(d.toString(), {
          ...options,
          editing: true,
          pending: secrets,
        })
      : { ...before, bots: [], errors: [] };
  const json = (d: Document, i: number) => {
    const item = d.getIn(["bots", i], true);
    return isMap(item) ? JSON.stringify(item.toJSON()) : "";
  };

  async function editor(index: number) {
    const work = doc.clone();
    const bots = seq(work);
    if (index === bots.items.length) bots.add(work.createNode({}));
    const item = bots.items[index];
    if (!isMap(item)) throw new Error("Expected a bot map.");
    const from = origin[index];
    const local = new Map(pending);
    const draft = {
      explicitChoices: from === undefined ? false : !!explicit.get(from),
    };
    const others = preview(work, local).bots.filter((_, i) => i !== index);
    const result = await editBot(io, work, item as YAMLMap, {
      index,
      saved: from === undefined ? undefined : before.bots[from],
      status: before,
      options,
      pending: local,
      taken: (name) =>
        others.some((bot) => bot.name.toLowerCase() === name.toLowerCase()),
      requireFresh: requireFreshBot,
      draft,
    });
    if (result !== "save") {
      console.log("Bot changes discarded.");
      return;
    }
    doc = work;
    pending = local;
    if (index === origin.length) origin.push(undefined);
    if (from !== undefined) explicit.set(from, draft.explicitChoices);
    console.log("Bot staged. Save and restart applies it.");
  }

  async function pickBot(label: string) {
    const names = preview(doc).bots.map((bot) => bot.name);
    console.log("\n" + label);
    names.forEach((name, i) => console.log(`${i + 1} - ${name}`));
    console.log("b - Cancel");
    const choice = (await io.ask("Bot number")).trim();
    const index = /^[1-9]\d*$/.test(choice) ? Number(choice) - 1 : -1;
    if (names[index]) return index;
    if (choice && sectionAction(choice) !== "back")
      console.log("Invalid choice.");
  }

  async function remove(index: number) {
    const from = origin[index];
    const status = preview(doc);
    const name = status.bots[index].name;
    if (from === undefined) {
      seq(doc).delete(index);
      origin.splice(index, 1);
      console.log(`Draft bot ${name} discarded.`);
      return;
    }
    const bot = before.bots[from];
    console.log(
      `Deleting retires ${bot.name}: its data stays and the name cannot be reused.`,
    );
    const typed = await io.ask(`Type ${bot.name} to confirm`);
    if (typed.trim() !== bot.name) {
      console.log("Deletion cancelled.");
      return;
    }
    const work = doc.clone();
    retireBot(work, index, bot, before.dataDir, (i) => status.bots[i].name);
    doc = work;
    origin.splice(index, 1);
    console.log(`${bot.name} will be retired on Save and restart.`);
  }

  async function botsSection() {
    rejectAliases(doc);
    const snapshot = {
      doc: doc.clone(),
      origin: [...origin],
      pending: new Map(pending),
      explicit: new Map(explicit),
    };
    for (;;) {
      const status = preview(doc);
      console.log("\nBots");
      if (!status.bots.length) console.log("No bots yet.");
      status.bots.forEach((bot, i) =>
        console.log(
          `  • ${bot.name} · ${GATEWAY_LABELS[bot.channel.type] ?? bot.channel.type}${bot.enabled ? "" : " · disabled"}${status.errors[i].length ? " · check settings" : ""}`,
        ),
      );
      const count = status.bots.length;
      console.log(
        "1 - New bot" +
          (count ? "\n2 - Edit bot\n3 - Delete bot" : "") +
          "\n" +
          SECTION_END,
      );
      const choice = (await io.ask("Choice")).trim().toLowerCase();
      const action = sectionAction(choice);
      if (action === "back") {
        ({ doc, origin, pending, explicit } = snapshot);
        return;
      }
      if (action === "save") return;
      try {
        if (choice === "1") await editor(count);
        else if (count && (choice === "2" || choice === "3")) {
          const index = await pickBot(
            choice === "2" ? "Edit bot" : "Delete bot",
          );
          if (index === undefined) continue;
          if (choice === "2") await editor(index);
          else await remove(index);
        } else if (choice) console.log("Invalid choice.");
      } catch (error) {
        io.signal?.throwIfAborted();
        console.log(message(error));
      }
    }
  }

  // Validate the whole bots draft like a sequence of single saves would.
  async function prepareBots() {
    const work = doc.clone();
    let next = work.toString();
    // Drop credentials no longer referenced by any bot.
    const used = new Map([...pending].filter(([ref]) => next.includes(ref)));
    const value = (ref: string) =>
      used.get(ref) ??
      readSecret(before.dataDir, ref) ??
      options.env[ref]?.trim();
    const config = inspectConfig(next, { ...options, pending: used });
    const changed = (i: number) => {
      const from = origin[i];
      return from === undefined || json(work, i) !== json(originalDoc, from);
    };
    const savedIssue = (issue: string) =>
      issue.replace(
        /bots\[(\d+)\]/g,
        (_, i) => `bots[${origin[Number(i)] ?? "new"}]`,
      );
    // A broken sibling must not prevent a repair. Reject new errors on
    // any row, and require every edited or new bot to be valid.
    for (const [i, issues] of config.errors.entries()) {
      if (!issues.length) continue;
      const from = origin[i];
      const previous = from === undefined ? undefined : before.errors[from];
      if (
        changed(i) ||
        issues.some((issue) => !previous?.includes(savedIssue(issue)))
      )
        throw new Error(issues.join("\n"));
    }
    const switches: Array<{ index: number; from: number; bot: BotConfig }> = [];
    for (const [i, bot] of config.bots.entries()) {
      if (!changed(i)) continue;
      const from = origin[i];
      if (from === undefined) {
        requireFreshBot(bot, config.dataDir);
        continue;
      }
      const previous = before.bots[from];
      const token = bot.invalidTokenEnv ?? bot.channel.tokenEnv;
      const oldToken = previous.invalidTokenEnv ?? previous.channel.tokenEnv;
      if (bot.channel.type !== previous.channel.type) {
        if (previous.channel.type !== "console")
          requireFreshBot(previous, before.dataDir);
      } else if (
        previous.channel.type === "telegram" &&
        token &&
        oldToken !== token &&
        (!oldToken ||
          !sameTelegramBot(oldToken, token, {
            [oldToken]: value(oldToken),
            [token]: value(token),
          }))
      )
        throw new Error(
          "Cannot verify the same Telegram bot identity. Set both token variables or add a new bot.",
        );
      if (token && token !== oldToken) reserveTokens(work, previous, token);
      if (
        previous.channel.type === "whatsapp_agent" &&
        bot.channel.type === "whatsapp_agent"
      ) {
        if (oldToken !== token) {
          const key = oldToken && value(oldToken);
          if (!key || !token || key !== value(token))
            requireFreshBot(bot, before.dataDir);
        }
        // Validation normalizes malformed allowlists to an empty list.
        const users = originalDoc.getIn(
          ["bots", from, "channel", "allowed_users"],
          true,
        );
        if (
          users != null &&
          (!isSeq(users) || users.items.length > 0) &&
          !bot.channel.allowedUsers.length
        )
          requireNoSavedOwner(bot, config.dataDir);
      }
      if (harnessChanged(previous, bot, config.dataDir))
        switches.push({ index: i, from, bot });
    }
    let switchCommit: Switch | undefined;
    if (switches.length > 1)
      throw new HarnessSwitchError(
        "Switch one bot's harness per save. Discard the other switch in Bots, then save again.",
      );
    if (switches.length && used.size > 0)
      throw new HarnessSwitchError(
        "Save gateway or MCP credential changes separately before switching this bot's harness. Nothing was changed.",
      );
    next = work.toString();
    try {
      for (const { index, from, bot } of switches) {
        switchCommit = await prepareSetupSwitch({
          configFile: file,
          before: before.bots[from],
          after: bot,
          explicitChoices: !!explicit.get(from),
          bots: config.bots,
          dataDir: config.dataDir,
          mcpPrivateHosts: config.mcpPrivateHosts,
          reservedPaths: config.reservedPaths,
          env: options.env,
        });
        if (switchCommit.defaultsCleared) {
          const path = ["bots", index, "agent"];
          work.deleteIn([...path, "model"]);
          work.deleteIn([...path, "effort"]);
          next = work.toString();
          const rechecked = inspectConfig(next, options);
          if (rechecked.errors[index]?.length)
            throw new Error(rechecked.errors[index].join("\n"));
        }
        switchCommit.saveOutgoing();
      }
    } catch (error) {
      switchCommit?.release();
      throw error;
    }
    return { next, used, switchCommit, config };
  }

  // Staged account removals and uninstalls must not strand a drafted bot.
  function requireHarnessFree(config: Status) {
    const h = harnesses!;
    const scope = { ...before, bots: config.bots, errors: config.errors };
    for (const p of h.original)
      if (!h.draft.some((d) => d.id === p.id) && profileInUse(scope, p.id))
        throw new Error(
          "Profile in use or configuration unsafe. Check bot bindings.",
        );
    for (const preset of h.removals.keys()) {
      const plan = prepareUninstall(scope, preset, h.original);
      if ("users" in plan && plan.users)
        throw new Error("Harness in use by: " + plan.users.join(", "));
    }
  }

  // Saved status plus pending bot drafts, for the in-section guards.
  function withDrafts(): Status {
    if (!botsChanged()) return before;
    const drafts = preview(doc).bots;
    return {
      ...before,
      bots: [...before.bots, ...drafts],
      errors: [...before.errors, ...drafts.map(() => [])],
    };
  }

  async function apply() {
    const harness = !!harnesses?.changed();
    const bots = botsChanged();
    const webSettings = webChanged();
    if (!harness && !bots && !webSettings && !written.length) {
      console.log("Nothing to save. Fio was not restarted.");
      return true;
    }
    let plan: Awaited<ReturnType<typeof prepareBots>> | undefined;
    try {
      // Every check runs before the first write.
      if (bots) plan = await prepareBots();
      if (plan && harness) requireHarnessFree(plan.config);
      // Harness changes first: they require the config they were drafted on.
      // Each step rebases its draft, so a later failure can be retried.
      if (harness) {
        harnesses!.commit();
        written.push("Harnesses");
        console.log("Saved harness changes.");
      }
      if (webSettings) {
        saveWeb(before.dataDir, web!.draft);
        web!.initial = web!.draft;
        written.push("Search & extract");
        console.log("Saved search and extraction settings.");
      }
      // fio.yaml last: nothing can fail after it before the restart.
      if (plan) {
        const { used } = plan;
        const commit = (replace: () => void) =>
          saveSecrets(before.dataDir, used, replace);
        if (original === undefined) {
          publishFirst(file, plan.next, commit);
          console.log(`Saved ${file}.`);
        } else {
          const backup = publish(file, original, plan.next, commit, false);
          console.log(`Saved ${file}. Backup at ${backup}.`);
        }
      }
    } catch (error) {
      plan?.switchCommit?.release();
      io.signal?.throwIfAborted();
      console.log(message(error));
      if (written.length)
        console.log(
          `Already saved: ${[...new Set(written)].join(", ")}. Save again to restart Fio with them.`,
        );
      console.log("Fio was not restarted. Unsaved drafts are kept.");
      return false;
    }
    // Files are published: a failed restart surfaces as an error.
    try {
      if (!existsSync(file)) {
        console.log("No fio.yaml yet, so Fio was not restarted.");
        return true;
      }
      await restartFio(
        file,
        before.dataDir,
        io.signal,
        plan?.switchCommit,
        plan ? original : undefined,
        plan?.next,
      );
      if (plan?.switchCommit) console.log(plan.switchCommit.summary);
    } finally {
      plan?.switchCommit?.release();
    }
    return true;
  }

  console.log("Enter keeps the current value. Hidden inputs are never shown.");
  for (;;) {
    const unsaved = [
      harnesses?.changed() && "Harnesses",
      botsChanged() && "Bots",
      webChanged() && "Search & extract",
    ].filter(Boolean);
    if (unsaved.length) console.log("\nUnsaved changes: " + unsaved.join(", "));
    console.log("\n" + ROOT_MENU);
    const choice = (await io.ask("Choice")).trim().toLowerCase();
    if (sectionAction(choice) === "save") {
      if (await apply()) return;
      continue;
    }
    try {
      if (choice === "1") {
        harnesses ??= harnessDraft(before);
        await profileMenu(io, withDrafts(), harnesses);
      } else if (choice === "2") await botsSection();
      else if (choice === "3") {
        checkWebPath(file, before.dataDir);
        if (!web) {
          const initial = readWeb(before.dataDir);
          web = { initial, draft: initial };
        }
        const next = await webMenu(
          web.draft,
          process.env,
          io.read,
          console.log,
        );
        if (next) web.draft = next;
      } else if (choice) console.log("Invalid choice.");
    } catch (error) {
      io.signal?.throwIfAborted();
      console.log(message(error));
    }
  }
}
