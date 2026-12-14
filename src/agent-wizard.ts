// Adapted from pi-bot's textMenu in scripts/setup-model.mjs (MIT, ForgeZ).
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { AcpAgent } from "./agents/acp.js";
import { selector, type Choices } from "./agents/options.js";
import type { BotConfig } from "./config.js";
import { harness, PRESETS } from "./harnesses.js";
import { inspectAgent } from "./manage.js";
import type { Ask } from "./wizard.js";

export async function selectOption(
  ask: Ask,
  bot: BotConfig,
  bots: BotConfig[],
  field: keyof Choices,
  dataDir: string,
  signal?: AbortSignal,
) {
  const title = field === "model" ? "Model" : "Thinking";
  // Discovery must not populate a new bot's reserved workspace on cancel.
  const temp = existsSync(bot.agent.cwd)
    ? undefined
    : mkdtempSync(join(tmpdir(), "fio-discover-"));
  const probe = temp
    ? {
        ...bot,
        agent: { ...bot.agent, cwd: temp },
        reservedTokenEnvs: bot.reservedTokenEnvs,
      }
    : bot;
  // OpenCode stalls on choices made in an ACP process left idle at the menu.
  // Close discovery before asking and confirm the choice in a fresh process.
  const { command } = bot.agent;
  const fresh =
    command === PRESETS.opencode.bin ||
    command === harness(dataDir, "opencode").agent.command;
  const inspect = (
    select: (agent: AcpAgent, id: string) => Promise<string | undefined>,
  ) => inspectAgent(probe, bots, {}, select, dataDir, signal);
  const pick = async (values: string[]) => {
    for (;;) {
      const choice = (await ask(`${title} (Enter keeps current)`)).trim();
      if (!choice || choice === "b") return;
      const selected = /^[1-9]\d*$/.test(choice)
        ? values[Number(choice) - 1]
        : values.find((v) => v === choice);
      if (selected) return selected;
      console.log("Select a listed option.");
    }
  };
  const confirm = async (agent: AcpAgent, id: string, selected: string) => {
    console.log(
      field === "model" ? "Checking model…" : "Checking thinking level…",
    );
    await agent.choose(
      id,
      field === "model"
        ? { model: selected }
        : { model: bot.agent.model, effort: selected },
    );
    return selected;
  };
  let listed: string[] | undefined;
  try {
    const selected = await inspect(async (agent, id) => {
      if (field === "effort" && bot.agent.model) {
        console.log("Checking model…");
        await agent.choose(id, { model: bot.agent.model });
      }
      const option = selector(agent.configs(id), field);
      if (!option?.values.length) {
        console.log(`${title}: not offered by this harness.`);
        return;
      }
      console.log(title);
      option.values.forEach((v, i) =>
        console.log(
          `${i + 1} - ${JSON.stringify(v)}${v === bot.agent[field] ? " (current)" : ""}`,
        ),
      );
      if (fresh) {
        listed = option.values;
        return;
      }
      const selected = await pick(option.values);
      return selected && confirm(agent, id, selected);
    });
    if (!listed) return selected;
    const chosen = await pick(listed);
    return chosen && (await inspect((agent, id) => confirm(agent, id, chosen)));
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true });
  }
}
