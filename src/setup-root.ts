// Sectioned setup: sections stage drafts, and only root s applies them once.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isMap, isSeq, type Document, type YAMLMap } from "yaml";
import {
  DEFAULT_TASK_TIMEOUT_MINUTES,
  inspectConfig,
  MAX_TASK_TIMEOUT_MINUTES,
  parseConfigDocument,
  removeLegacyA2a,
  type BotConfig,
  type ParseOptions,
} from "./config.js";
import {
  harnessChanged,
  HarnessSwitchError,
  type prepareSetupSwitch,
} from "./harness-switch.js";
import { rejectAliases } from "./manage.js";
import {
  describeCronCorrection,
  listCronCorrections,
  removeCronCorrection,
} from "./memory/cron-corrections.js";
import { harnessDraft, profileMenu, type HarnessDraft } from "./profiles.js";
import { prepareUninstall, profileInUse } from "./harness-uninstall.js";
import { ROOT_MENU, SECTION_END, sectionAction } from "./setup-menu.js";
import {
  applyBotHarnessSwitch,
  publishSetupConfig,
  resolveSecretValue,
  validateEditedBotChannel,
} from "./setup-shared.js";
import {
  transaction,
  publishWithTelegramResets,
  type TelegramReset,
} from "./store.js";
import { readWeb, saveWeb } from "./web/config.js";
import { checkWebPath, webMenu, type WebSettings } from "./web/setup.js";
import {
  editBot,
  GATEWAY_LABELS,
  type EditorContext,
  type Input,
  type Status,
} from "./wizard.js";
import { requireFreshBot, restartFio, retireBot } from "./bots.js";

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
  if (removeLegacyA2a(doc)) {
    removeLegacyA2a(originalDoc);
    console.log(
      "Legacy HTTP collaboration settings will be removed when you save. Set Team tags under Bots to connect bots.",
    );
  }
  let origin: Array<number | undefined> = before.bots.map((_, i) => i);
  let pending = new Map<string, string>();
  let explicit = new Map<number, boolean>();
  let confirmedTelegram = new Map<number, string>();
  let harnesses: HarnessDraft | undefined;
  let web: { initial: WebSettings; draft: WebSettings } | undefined;

  async function cronCorrectionsSection() {
    const database = join(before.dataDir, "fio.sqlite");
    const scopes = before.bots.flatMap(({ name, channel }) =>
      channel?.type === "telegram"
        ? channel.allowedUserIds.map((id) => ({ name, chatId: String(id) }))
        : [],
    );
    const rows = () => {
      if (!existsSync(database) || !scopes.length) return [];
      const db = new DatabaseSync(database, { readOnly: true });
      try {
        return scopes.flatMap(({ name, chatId }) =>
          listCronCorrections(db, name, chatId).map((row) => ({
            row,
            name,
            chatId,
          })),
        );
      } finally {
        db.close();
      }
    };
    for (;;) {
      console.log("\nSmart Cron corrections");
      const corrections = rows();
      if (!corrections.length) {
        console.log("No current Smart Cron corrections.");
        return;
      }
      for (const { row, name, chatId } of corrections) {
        console.log(
          `  #${row.schedule_id} · ${name} · Telegram ${chatId}\n` +
            describeCronCorrection(row).replace(/[\p{Cc}]/gu, (char) =>
              char === "\n" ? char : "",
            ),
        );
      }
      console.log("b - Back");
      const choice = (
        await io.ask("Schedule ID to remove its correction")
      ).trim();
      if (sectionAction(choice) === "back") return;
      const selected = /^#?[1-9]\d*$/.test(choice)
        ? corrections.find(
            ({ row }) => row.schedule_id === Number(choice.replace(/^#/, "")),
          )
        : undefined;
      if (!selected) {
        if (choice) console.log("Invalid schedule ID.");
        continue;
      }
      const { row, name, chatId } = selected;
      const answer = await io.ask(
        `Remove correction for Smart Cron #${row.schedule_id} now (no restart needed)? [y/N]`,
      );
      if (!/^y(?:es)?$/i.test(answer.trim())) continue;
      const db = new DatabaseSync(database);
      try {
        db.exec("PRAGMA busy_timeout = 5000");
        const removed = transaction(db, () => {
          const [current] = listCronCorrections(
            db,
            name,
            chatId,
            row.schedule_id,
          );
          return (
            current?.owner === row.owner &&
            current.run_id === row.run_id &&
            current.text === row.text &&
            removeCronCorrection(db, current)
          );
        });
        console.log(
          removed
            ? "Correction removed."
            : "Correction changed. Review it before trying again.",
        );
      } finally {
        db.close();
      }
    }
  }

  async function cronSection() {
    const names = preview(doc).bots.map((bot) => bot.name);
    if (!names.length) {
      console.log("No bots configured yet.");
      return;
    }
    const database = join(before.dataDir, "fio.sqlite");
    const rows = existsSync(database)
      ? (() => {
          const db = new DatabaseSync(database, { readOnly: true });
          try {
            return db
              .prepare(
                "SELECT id,bot FROM schedules WHERE kind='agent' ORDER BY id",
              )
              .all() as { id: number; bot: string }[];
          } finally {
            db.close();
          }
        })()
      : [];
    const tasks = rows.flatMap(({ id, bot }) => {
      const name = bot.slice(bot.lastIndexOf(":") + 1);
      const index = names.indexOf(name);
      return index === -1 ? [] : [{ id, name, index }];
    });
    const work = doc.clone();
    const path = (index: number) => [
      "bots",
      index,
      "smart_cron_timeout_minutes",
    ];
    const readTimeouts = (
      index: number,
    ): { botDefault?: number; overrides: Record<number, number> } => {
      const node = work.getIn(path(index), true);
      if (isMap(node)) {
        const raw = node.toJSON() as Record<string, unknown>;
        const overrides: Record<number, number> = {};
        let botDefault: number | undefined;
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v !== "number") continue;
          if (k === "default") botDefault = v;
          else if (/^[1-9]\d*$/.test(k)) overrides[Number(k)] = v;
        }
        return { botDefault, overrides };
      }
      const scalar = work.getIn(path(index));
      if (typeof scalar === "number")
        return { botDefault: scalar, overrides: {} };
      return { overrides: {} };
    };
    const writeTimeouts = (
      index: number,
      botDefault: number | undefined,
      overrides: Record<number, number>,
    ) => {
      const hasOverrides = Object.keys(overrides).length > 0;
      if (botDefault === undefined && !hasOverrides) {
        work.deleteIn(path(index));
      } else if (botDefault !== undefined && !hasOverrides) {
        work.setIn(path(index), botDefault);
      } else {
        const map = new Map<string, number>();
        if (botDefault !== undefined) map.set("default", botDefault);
        for (const [k, v] of Object.entries(overrides)) map.set(k, v);
        const node = work.createNode(map);
        if (isMap(node)) node.flow = true;
        work.setIn(path(index), node);
      }
    };
    for (;;) {
      console.log("\nSmart Cron timeouts");
      console.log("Bot defaults (all Smart Crons):");
      names.forEach((name, index) => {
        const { botDefault } = readTimeouts(index);
        console.log(
          `  ${name} · ${botDefault ?? DEFAULT_TASK_TIMEOUT_MINUTES} min${botDefault == null ? " (default)" : ""}`,
        );
      });
      if (tasks.length) {
        console.log("Task overrides:");
        for (const task of tasks) {
          const { botDefault, overrides } = readTimeouts(task.index);
          const override = overrides[task.id];
          const effective =
            override ?? botDefault ?? DEFAULT_TASK_TIMEOUT_MINUTES;
          const suffix =
            override != null
              ? ""
              : botDefault != null
                ? " (bot default)"
                : " (default)";
          console.log(
            `  #${task.id} · ${task.name} · ${effective} min${suffix}`,
          );
        }
      }
      console.log(SECTION_END);
      const choice = (
        await io.ask(tasks.length ? "Bot name or schedule ID" : "Bot name")
      ).trim();
      if (sectionAction(choice) === "back") return;
      if (sectionAction(choice) === "save") {
        doc = work;
        return;
      }
      const isNumeric = /^[1-9]\d*$/.test(choice);
      const task = isNumeric
        ? tasks.find((t) => t.id === Number(choice))
        : undefined;
      const botIndex =
        task === undefined
          ? names.findIndex((n) => n.toLowerCase() === choice.toLowerCase())
          : -1;
      if (!task && botIndex === -1) {
        if (choice)
          console.log(
            isNumeric
              ? "Invalid schedule ID."
              : "Invalid bot name or schedule ID.",
          );
        continue;
      }
      if (task) {
        const { botDefault, overrides } = readTimeouts(task.index);
        const fallback = botDefault ?? DEFAULT_TASK_TIMEOUT_MINUTES;
        const answer = (
          await io.ask(
            `Timeout in minutes (1-${MAX_TASK_TIMEOUT_MINUTES}; default resets to ${fallback}; Enter keeps current)`,
          )
        )
          .trim()
          .toLowerCase();
        if (!answer) continue;
        const minutes = answer === "default" ? null : Number(answer);
        if (
          minutes !== null &&
          (!/^[1-9]\d*$/.test(answer) || minutes > MAX_TASK_TIMEOUT_MINUTES)
        ) {
          console.log("Invalid timeout.");
          continue;
        }
        if (minutes === null) delete overrides[task.id];
        else overrides[task.id] = minutes;
        writeTimeouts(task.index, botDefault, overrides);
      } else {
        const botName = names[botIndex];
        const { overrides } = readTimeouts(botIndex);
        const answer = (
          await io.ask(
            `Timeout in minutes for all ${botName} Smart Crons (1-${MAX_TASK_TIMEOUT_MINUTES}; default resets to ${DEFAULT_TASK_TIMEOUT_MINUTES}; Enter keeps current)`,
          )
        )
          .trim()
          .toLowerCase();
        if (!answer) continue;
        const minutes = answer === "default" ? undefined : Number(answer);
        if (
          minutes !== undefined &&
          (!/^[1-9]\d*$/.test(answer) || minutes > MAX_TASK_TIMEOUT_MINUTES)
        ) {
          console.log("Invalid timeout.");
          continue;
        }
        writeTimeouts(botIndex, minutes, overrides);
      }
    }
  }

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
    const draft: EditorContext["draft"] = {
      explicitChoices: from === undefined ? false : !!explicit.get(from),
      confirmedTelegramBotId:
        from === undefined ? undefined : confirmedTelegram.get(from),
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
    if (from !== undefined) {
      explicit.set(from, draft.explicitChoices);
      if (draft.confirmedTelegramBotId)
        confirmedTelegram.set(from, draft.confirmedTelegramBotId);
      else confirmedTelegram.delete(from);
    }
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
      confirmedTelegram: new Map(confirmedTelegram),
    };
    for (;;) {
      const status = preview(doc);
      console.log("\nBots");
      if (!status.bots.length) console.log("No bots yet.");
      status.bots.forEach((bot, i) => {
        const gateway = bot.channel?.type;
        console.log(
          `  • ${bot.name} · ${gateway ? (GATEWAY_LABELS[gateway] ?? gateway) : "None"}${bot.enabled ? "" : " · disabled"}${status.errors[i].length ? " · check settings" : ""}`,
        );
      });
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
        ({ doc, origin, pending, explicit, confirmedTelegram } = snapshot);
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
      resolveSecretValue(before.dataDir, ref, used, options.env);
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
    const resets = new Map<string, TelegramReset>();
    const switches: Array<{ index: number; from: number; bot: BotConfig }> = [];
    for (const [i, bot] of config.bots.entries()) {
      if (!changed(i)) continue;
      const from = origin[i];
      if (from === undefined) {
        requireFreshBot(bot, config.dataDir);
        continue;
      }
      const previous = before.bots[from];
      const users = originalDoc.getIn(
        ["bots", from, "channel", "allowed_users"],
        true,
      );
      const reset = validateEditedBotChannel({
        doc: work,
        previous,
        bot,
        previousUsers: users,
        dataDir: config.dataDir,
        value,
        confirmedTelegramBotId: confirmedTelegram.get(from),
      });
      if (reset) resets.set(bot.name, reset);
      if (harnessChanged(previous, bot, config.dataDir))
        switches.push({ index: i, from, bot });
    }
    let switchCommit: Switch | undefined;
    if (switches.length > 1)
      throw new HarnessSwitchError(
        "Switch one bot's harness per save. Discard the other switch in Bots, then save again.",
      );
    next = work.toString();
    try {
      for (const { index, from, bot } of switches) {
        ({ switchCommit, next } = await applyBotHarnessSwitch({
          file,
          doc: work,
          index,
          previous: before.bots[from],
          bot,
          explicitChoices: !!explicit.get(from),
          bots: config.bots,
          dataDir: config.dataDir,
          mcpPrivateHosts: config.mcpPrivateHosts,
          reservedPaths: config.reservedPaths,
          options,
          pendingCount: used.size,
        }));
      }
    } catch (error) {
      switchCommit?.release();
      throw error;
    }
    return { next, used, switchCommit, config, resets };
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
      // Publish fio.yaml last, with any confirmed Telegram resets.
      if (plan) {
        const { next, used, resets } = plan;
        const backup = publishWithTelegramResets(
          join(before.dataDir, "fio.sqlite"),
          resets,
          () =>
            publishSetupConfig({
              file,
              dataDir: before.dataDir,
              original,
              next,
              secrets: used,
              quiet: true,
            }),
        );
        console.log(
          backup === undefined
            ? `Saved ${file}.`
            : `Saved ${file}. Backup at ${backup}.`,
        );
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
      } else if (choice === "4") await cronSection();
      else if (choice === "5") await cronCorrectionsSection();
      else if (choice) console.log("Invalid choice.");
    } catch (error) {
      io.signal?.throwIfAborted();
      console.log(message(error));
    }
  }
}
