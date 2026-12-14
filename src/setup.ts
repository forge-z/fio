import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setupInput } from "./setup-input.js";
import { stringify } from "yaml";
import { parseConfig } from "./config.js";
import { harness, NEW_PRESETS, quote } from "./harnesses.js";

export async function setup(file: string) {
  const dir = process.env.FIO_DATA_DIR
    ? resolve(process.env.FIO_DATA_DIR)
    : join(dirname(file), "data");
  const input = setupInput();
  const { ask } = input;
  try {
    if (process.stdin.isTTY)
      return await (
        await import("./bots.js")
      ).administer(file, ask, input.read, input.signal, input.discardPaste);
    if (existsSync(file))
      return await (await import("./bots.js")).administer(file, ask);
    const id = (
      await ask(`Harness ACP (${NEW_PRESETS.join(", ")}, custom)`, "codex")
    ).toLowerCase();
    const selected = NEW_PRESETS.includes(id)
      ? harness(dir, id, { configFile: file })
      : undefined;
    let agent;
    let download = false;
    if (selected) {
      selected.requireSafe([]);
      agent = selected.agent;
      const installed = existsSync(agent.command);
      const answer = await ask(
        installed
          ? `Reuse installed harness at ${agent.command}? (y/n)`
          : "Install CLI and ACP adapter in the data directory? (y/n)",
        installed ? "n" : "y",
      );
      if (!/^y(es)?$/i.test(answer))
        throw new Error("Setup cancelled; no configuration was written.");
      download = !installed;
    } else if (id === "custom") {
      const command = await ask(
        "Installed ACP executable (absolute path or command on PATH)",
      );
      const parsed: unknown = JSON.parse(
        await ask("ACP arguments (JSON array)", "[]"),
      );
      if (!Array.isArray(parsed) || !parsed.every((s) => typeof s === "string"))
        throw new Error("ACP arguments must be a JSON array of strings.");
      agent = { command, args: parsed, env: {} };
    } else throw new Error("Unknown harness. Choose a preset or custom.");

    const type = (
      await ask("Channel (telegram, whatsapp_agent, console)", "console")
    ).toLowerCase();
    if (!["telegram", "whatsapp_agent", "console"].includes(type))
      throw new Error("Unknown channel.");
    const channel: Record<string, unknown> = { type };
    if (type === "telegram") {
      const ids = (
        await ask(
          "Allowed numeric Telegram user IDs (comma-separated; empty denies everyone)",
        )
      )
        .split(/[,\s]+/)
        .filter(Boolean);
      channel.token_env = "TELEGRAM_BOT_TOKEN";
      if (
        ids.some(
          (value) =>
            !/^[0-9]+$/.test(value) ||
            !Number.isSafeInteger(Number(value)) ||
            Number(value) < 1,
        )
      )
        throw new Error("Enter positive numeric Telegram user IDs.");
      channel.allowed_user_ids = ids.map(Number);
    } else if (type === "whatsapp_agent") {
      channel.token_env = "WA_AGENT_TOKEN";
    }
    const cwd = join(dir, "workspace");
    const text = stringify({
      bots: [{ name: id, channel, agent: { ...agent, cwd } }],
    });
    const config = parseConfig(text, {
      baseDir: dirname(file),
      configFile: file,
      env: process.env,
    });
    if (selected && !download) selected.requireSafe(config.bots);
    if (selected && download) {
      try {
        // Piped setup historically checks only the adapter.
        selected.install(config.bots, process.env, () =>
          existsSync(selected.agent.command),
        );
      } catch {
        throw new Error("Installation failed; configuration was not written.");
      }
    }
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    publishFirst(file, text);
    console.log(`\nSaved ${file}.`);
    if (selected) {
      const { preset, binDir } = selected;
      console.log(
        `Login/configuration (in the same terminal or container):\n  export PATH=${quote(binDir)}:"$PATH"\n  ${preset.login}${preset.legacyHint ?? ""}`,
      );
      if (preset.keys?.length)
        console.log(
          `Optional provider credential: set ${preset.keys.join(" or ")} in the runtime environment, not the YAML.`,
        );
    } else
      console.log(
        "Use the harness vendor's login or configuration in its persistent HOME; see its documentation.",
      );
    if (channel.token_env)
      console.log(
        `Set ${channel.token_env} in the runtime environment (Coolify Environment Variables); never paste it into this wizard.`,
      );
    console.log(
      `Test the agent with: fio chat --bot ${id} --config ${quote(file)}`,
    );
  } finally {
    input.close();
  }
}

export function publishFirst(
  file: string,
  text: string,
  commit: (replace: () => void) => void = (replace) => replace(),
) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // Publish only a complete file and never replace a concurrent setup.
  const staging = mkdtempSync(join(dirname(file), ".fio-setup-"));
  try {
    const candidate = join(staging, "fio.yaml");
    writeFileSync(candidate, text, { mode: 0o600 });
    commit(() => linkSync(candidate, file));
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
