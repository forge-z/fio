// Adapted from pi-bot's scripts/setup-model.mjs (aggregator setup).
// Copyright (c) 2026 ForgeZ, MIT License.
import { Document, isMap, isSeq, type YAMLMap, YAMLSeq } from "yaml";
import { MCP_NAME, RESERVED_MCP_NAMES, validMcpUrl } from "./config.js";
import { warnPiHttpMcp } from "./harnesses.js";
import { SECTION_END, sectionAction } from "./setup-menu.js";
import { newRef, secretKind } from "./secrets.js";
import {
  beginCustomOauthLogin,
  completeCustomOauthPaste,
  ClientIdRequiredError,
} from "./custom-oauth.js";
import {
  beginMcpOauthLogin,
  completeOauthPaste,
  executorOauthUrl,
  EXECUTOR_MCP_URL,
  McpOauthError,
  type OauthOptions,
} from "./mcp-oauth.js";
import {
  EXECUTOR_CLOUD_HOST,
  ExecutorCliError,
  executable,
  executorInstallBinary,
  executorProfileDir,
  executorSignIn,
  installExecutorCli,
  newProfileId,
  resolveExecutorCommand,
  signInState,
  type ExecutorCliOptions,
} from "./executor-cli.js";

interface Input {
  ask: (label: string, fallback?: string) => Promise<string>;
  read: ReturnType<typeof import("./setup-input.js").setupInput>["read"];
}
const composioUrl = "https://connect.composio.dev/mcp";
const header = "x-consumer-api-key";
const providers = [
  { kind: "composio", label: "Composio API key", name: "composio" },
  { kind: "executor", label: "Executor API key", name: "executor" },
  { kind: "executor-cli", label: "Executor CLI", name: "executor" },
  {
    kind: "oauth",
    label: "Executor custom connection link + OAuth PKCE",
    name: "executor-oauth",
  },
  { kind: "custom", label: "Custom URL", name: "" },
] as const;

// A matching name alone could be a user's own server, including legacy env credentials.
function managed(row: unknown) {
  if (!isMap(row)) return;
  if (row.get("type") === "executor") {
    const connection = row.get("connection");
    if (typeof connection !== "string" || !connection) return;
    const command = row.get("command");
    const profile = row.get("profile");
    return {
      kind: "executor-cli" as const,
      connection,
      command: typeof command === "string" ? command : "executor",
      profile: typeof profile === "string" ? profile : undefined,
      ref: undefined as string | undefined,
    };
  }
  if (row.get("type") !== "http") return;
  const bearer = row.get("bearer_env");
  if (
    typeof bearer === "string" &&
    (secretKind(bearer) === "custom" || secretKind(bearer) === "login")
  )
    return { kind: "custom" as const, ref: bearer };
  const composio = row.get("url") === composioUrl;
  if (!composio && row.get("url") !== EXECUTOR_MCP_URL) return;
  const ref = composio ? row.getIn(["headers_env", header]) : bearer;
  if (typeof ref !== "string") return;
  const kind = secretKind(ref);
  if (composio ? kind === "composio" : kind === "oauth" || kind === "executor")
    return { kind, ref };
}
function pickItem<T>(items: readonly T[], input: string) {
  return /^[1-9]\d*$/.test(input) ? items[Number(input) - 1] : undefined;
}
function serverLabel(row: unknown, info: ReturnType<typeof managed>) {
  const raw = isMap(row) ? row.get("name") : undefined;
  const name = typeof raw === "string" ? raw.trim() : "";
  if (info?.kind === "custom" && secretKind(info.ref) === "login")
    return `${name || "unnamed"} (custom, OAuth)`;
  if (!info || info.kind === "custom") return `${name || "unnamed"} (custom)`;
  const provider = providers.find((p) => p.kind === info.kind)!;
  return `${name || provider.name} (${provider.label})`;
}
function endpoint(url: unknown) {
  if (typeof url === "string") return URL.parse(url)?.href;
}

function publicConnection(link: string) {
  const resource = executorOauthUrl(link);
  if (resource && new URL(resource).searchParams.has("connection"))
    return resource;
}
async function signIn(io: Input, link: string, options: OauthOptions) {
  const resource = publicConnection(link);
  if (!resource) {
    console.log(
      "Enter a public HTTPS Executor /mcp link with a connection parameter.",
    );
    return;
  }
  try {
    const { url, credential } = await beginMcpOauthLogin({
      ...options,
      resource,
    });
    const callback = await io.read(
      [
        "Open this link and choose the matching scoped connection.",
        "Choose Automatic, Through your agent, or In your client for approvals.",
        url,
        "Paste the final browser URL even if the page fails to load (hidden): ",
      ].join("\n"),
      true,
    );
    if (callback && callback !== "b")
      return JSON.stringify(
        await completeOauthPaste(credential, callback, options),
      );
  } catch (error) {
    if (!(error instanceof McpOauthError)) throw error;
    console.log(error.message);
  }
}

async function customSignIn(
  io: Input,
  resource: string,
  bot: string,
  name: string,
  options: OauthOptions,
) {
  try {
    const login = { ...options, resource, bot, name };
    let result;
    try {
      result = await beginCustomOauthLogin(login);
    } catch (error) {
      if (!(error instanceof ClientIdRequiredError)) throw error;
      console.log(error.message);
      const clientId = (
        await io.read("Public client ID (hidden): ", true, true)
      ).trim();
      if (!clientId || sectionAction(clientId) === "back") return;
      result = await beginCustomOauthLogin({
        ...login,
        clientId,
        expectedRedirectUri: error.redirectUri,
        expectedIssuer: error.issuer,
      });
    }
    const { url, credential } = result;
    const callback = await io.read(
      [
        "Open this link to sign in. Check the server and permissions before you approve.",
        url,
        "Paste the final browser URL even if the page fails to load (hidden): ",
      ].join("\n"),
      true,
      true,
    );
    if (!callback || sectionAction(callback) === "back") return;
    return JSON.stringify(
      await completeCustomOauthPaste(credential, callback, options),
    );
  } catch (error) {
    if (!(error instanceof McpOauthError)) throw error;
    console.log(error.message);
  }
}

type MenuEntry = {
  index: number;
  name: unknown;
  info: ReturnType<typeof managed>;
};

/**
 * Executor CLI: name the per-bot connection, resolve the binary (PATH, then
 * the private install, then an optional verified download), then run the
 * device-code login into a fresh per-attempt profile. `whoami` must report
 * the explicit cloud host and a scoped grant for exactly this connection —
 * the YAML row gets the opaque profile id only after that succeeds.
 */
async function executorCliEntry(
  io: Input,
  servers: YAMLSeq,
  entries: MenuEntry[],
  options: OauthOptions & ExecutorCliOptions,
  botName: string,
) {
  const { dataDir } = options;
  if (!dataDir) {
    console.log("Executor CLI needs a configured data directory.");
    return false;
  }
  const connection = (
    await io.ask("Executor connection name (a scoped sign-in for this bot)")
  ).trim();
  if (!connection || sectionAction(connection) === "back") return false;
  if (
    !MCP_NAME.test(connection) ||
    RESERVED_MCP_NAMES.includes(connection.toLowerCase()) ||
    !MCP_NAME.test(`executor-${connection}`)
  ) {
    console.log(
      "Use up to 64 letters, digits, dots, underscores or hyphens. Start with a letter or digit and avoid reserved names, or choose a shorter connection name.",
    );
    return false;
  }
  const existing = entries.find(
    (entry) =>
      entry.info?.kind === "executor-cli" &&
      entry.info.connection === connection,
  );
  const env = options.env ?? process.env;
  const privateBinary = executorInstallBinary(dataDir);
  let command =
    (existing?.info?.kind === "executor-cli" ? existing.info.command : "") ||
    (resolveExecutorCommand("executor", env.PATH) ? "executor" : "") ||
    (executable(privateBinary) ? privateBinary : "");
  if (!command) {
    const install = (
      await io.ask(
        "No Executor CLI found. Download the verified official Linux build into the data directory? (y/n)",
        "n",
      )
    ).trim();
    if (!/^y(es)?$/i.test(install)) return false;
    try {
      command = await installExecutorCli({ ...options, dataDir, env });
    } catch (error) {
      console.log(
        error instanceof ExecutorCliError
          ? error.message
          : "The Executor CLI install failed.",
      );
      return false;
    }
  }
  const savedId =
    existing?.info?.kind === "executor-cli" ? existing.info.profile : undefined;
  const saved =
    savedId !== undefined &&
    signInState(
      executorProfileDir(dataDir, botName, connection, savedId),
      connection,
    );
  let profile = saved ? savedId : undefined;
  const offer = await io.ask(
    saved
      ? `Connection '${connection}' is still signed in. Sign in again to ${EXECUTOR_CLOUD_HOST}? (y/n)`
      : `Sign in to Executor Cloud (${EXECUTOR_CLOUD_HOST}) now? Approve connection '${connection}' on the device page. (y/n)`,
    saved ? "n" : "y",
  );
  if (/^y(es)?$/i.test(offer.trim())) {
    for (;;) {
      // A fresh profile per attempt: a failed or wrong sign-in can never
      // disturb the credentials this server already uses.
      const id = newProfileId();
      const profileDir = executorProfileDir(dataDir, botName, connection, id);
      const result = executorSignIn(command, profileDir, connection, {
        ...options,
        env,
      });
      if (result.ok) {
        profile = id;
        console.log(
          `Signed in to ${EXECUTOR_CLOUD_HOST} as connection '${connection}'.`,
        );
        break;
      }
      console.log(
        result.reported
          ? `Sign-in reached ${result.reported} — that does not match connection '${connection}'.`
          : "Sign-in did not complete.",
      );
      const retry = (
        await io.ask(
          `Sign in again choosing connection '${connection}'? (y/n)`,
          "y",
        )
      ).trim();
      if (!/^y(es)?$/i.test(retry)) break;
    }
    if (!profile)
      console.log("The server stays unavailable until this bot signs in here.");
  } else if (!saved)
    console.log(
      "Skipped sign-in. The server stays unavailable until this bot signs in here.",
    );
  if (existing) {
    const row = servers.items[existing.index] as YAMLMap;
    if (command === "executor") row.delete("command");
    else row.set("command", command);
    if (profile) row.set("profile", profile);
    return true;
  }
  const names = new Set(entries.map((entry) => String(entry.name ?? "")));
  let unique = `executor-${connection}`;
  for (let suffix = 2; names.has(unique); suffix++)
    unique = `executor-${connection}-${suffix}`;
  servers.add(
    new Document().createNode({
      name: unique,
      type: "executor",
      connection,
      ...(command === "executor" ? {} : { command }),
      ...(profile ? { profile } : {}),
    }),
  );
  return true;
}

export function warnPiHttp(bot: YAMLMap, servers: unknown) {
  warnPiHttpMcp(
    bot.getIn(["agent", "command"]),
    isSeq(servers) &&
      servers.items.some((row) => isMap(row) && row.get("type") === "http"),
  );
}

export async function mcpMenu(
  io: Input,
  bot: YAMLMap,
  secrets: Map<string, string>,
  options: OauthOptions & ExecutorCliOptions = {},
  botName = String(bot.get("name") ?? ""),
): Promise<"back"> {
  const current = bot.get("mcp_servers");
  if (current != null && !isSeq(current))
    throw new Error("mcp_servers must be a list.");
  const servers = isSeq(current) ? current.clone() : new YAMLSeq();
  const draft = new Map(secrets);
  let changed = false;
  for (;;) {
    const entries = servers.items.map((row, index) => {
      const info = managed(row);
      const url =
        isMap(row) && row.get("type") === "http" ? row.get("url") : undefined;
      const name = isMap(row) ? row.get("name") : undefined;
      return { index, name, info, url, label: serverLabel(row, info) };
    });
    console.log("\nMCP · " + (botName || "new bot"));
    warnPiHttp(bot, servers);
    if (entries.length) {
      console.log("Configured");
      for (const entry of entries) console.log("  • " + entry.label);
    } else console.log("No MCP servers configured.");
    providers.forEach(({ label }, index) =>
      console.log(`${index + 1} - ${label}`),
    );
    if (entries.length) console.log("r - Remove MCP server");
    console.log(SECTION_END);
    const choice = (await io.ask("Choice")).trim().toLowerCase();
    const action = sectionAction(choice);
    if (action === "back") return "back";
    if (action === "save") {
      if (changed) {
        bot.set("mcp_servers", servers);
        secrets.clear();
        for (const [key, value] of draft) secrets.set(key, value);
      }
      return "back";
    }
    if (choice === "r") {
      if (!entries.length) {
        console.log("No MCP servers to remove.");
        continue;
      }
      console.log("\nRemove MCP server");
      entries.forEach((entry, i) => console.log(`${i + 1} - ${entry.label}`));
      console.log("b - Back");
      const pick = (await io.ask("Choice")).trim().toLowerCase();
      if (!pick || sectionAction(pick) === "back") continue;
      const target = pickItem(entries, pick);
      if (!target) {
        console.log("Invalid choice.");
        continue;
      }
      const confirm = (
        await io.ask(`Remove ${target.label}? (y/n)`, "n")
      ).trim();
      if (!/^y(es)?$/i.test(confirm)) {
        console.log("Removal cancelled.");
        continue;
      }
      servers.delete(target.index);
      if (target.info?.ref) draft.delete(target.info.ref);
      changed = true;
      continue;
    }
    const selected = pickItem(providers, choice);
    if (!selected) {
      console.log(
        entries.length
          ? "Choose 1, 2, 3, 4, 5, r, b or s."
          : "Choose 1, 2, 3, 4, 5, b or s.",
      );
      continue;
    }
    if (!botName) {
      console.log("Choose a bot name first.");
      continue;
    }
    const { kind, label } = selected;
    if (kind === "executor-cli") {
      if (
        await executorCliEntry(
          io,
          servers as YAMLSeq,
          entries,
          options,
          botName,
        )
      )
        changed = true;
      continue;
    }
    let name: string = selected.name;
    let url = kind === "composio" ? composioUrl : EXECUTOR_MCP_URL;
    let existing = entries.find((entry) => entry.info?.kind === kind);
    if (kind === "custom") {
      name = (await io.ask("Server name (use the same name to edit)")).trim();
      if (!name || sectionAction(name) === "back") continue;
      if (
        !MCP_NAME.test(name) ||
        RESERVED_MCP_NAMES.includes(name.toLowerCase())
      ) {
        console.log(
          "Use up to 64 letters, digits, dots, underscores or hyphens. Start with a letter or digit and avoid reserved names.",
        );
        continue;
      }
      existing = entries.find((entry) => entry.name === name);
      if (existing) {
        const row = servers.items[existing.index] as YAMLMap;
        if (
          row.get("type") !== "http" ||
          row.has("headers_env") ||
          (row.has("bearer_env") && existing.info?.kind !== "custom")
        ) {
          console.log(
            "That server name is already in use. Choose another name.",
          );
          continue;
        }
      }
      url = (
        await io.read("HTTPS URL: ", false, false, {
          publicUrl: (text) => (validMcpUrl(text) ? text : undefined),
        })
      ).trim();
      if (!url || sectionAction(url) === "back") continue;
      if (!validMcpUrl(url)) {
        console.log(
          "Enter a public HTTPS URL without credentials, query or fragment.",
        );
        continue;
      }
    }
    // Executor API key and OAuth share a placeholder but target different resources.
    const destination = endpoint(url);
    if (
      existing?.url !== url &&
      entries.some(
        (entry) =>
          entry !== existing &&
          (kind === "custom" || !entry.info || entry.info.kind === "custom") &&
          endpoint(entry.url) === destination,
      )
    ) {
      console.log("That MCP URL is already configured.");
      continue;
    }
    let secret = "";
    let credentialKind: typeof kind | "login" = kind;
    if (kind === "custom") {
      console.log(
        "1 - No authentication\n2 - API key or Bearer token\n3 - Sign in with OAuth\nb - Back",
      );
      const method = await io.read(
        existing?.url === url
          ? "Authentication (Enter to keep): "
          : "Authentication: ",
        false,
        true,
        { choices: ["1", "2", "3", "b"] },
      );
      if (method === "2") {
        const token = (
          await io.read("API key or Bearer token (hidden): ", true, true)
        ).trim();
        if (!token || sectionAction(token) === "back") continue;
        if (/[^!-~]/.test(token)) {
          console.log("Invalid credential.");
          continue;
        }
        secret = JSON.stringify({ url, token });
      } else if (method === "3") {
        const credential = await customSignIn(io, url, botName, name, options);
        if (!credential) continue;
        secret = credential;
        credentialKind = "login";
      } else if (method !== "1") continue;
    } else {
      const hidden = kind !== "oauth";
      const hints = hidden ? ["hidden"] : [];
      if (existing) hints.push("Enter to keep");
      const suffix = hints.length ? ` (${hints.join(", ")})` : "";
      const value = (
        await io.read(
          `${label}${suffix}: `,
          hidden,
          false,
          hidden ? undefined : { publicUrl: publicConnection },
        )
      ).trim();
      if (value === "b" || !value) continue;
      if (kind === "oauth") {
        const credential = await signIn(io, value, options);
        if (!credential) continue;
        secret = credential;
      } else secret = value;
    }
    if (
      (kind !== "custom" && kind !== "oauth" && /[^!-~]/.test(secret)) ||
      Buffer.byteLength(secret) > 128 * 1024
    ) {
      console.log("Invalid credential.");
      continue;
    }
    const ref = secret ? newRef(credentialKind, botName) : undefined;
    if (existing) {
      const row = servers.items[existing.index] as YAMLMap;
      if (kind === "custom") row.set("url", url);
      if (ref)
        row.setIn(
          kind === "composio" ? ["headers_env", header] : ["bearer_env"],
          ref,
        );
      else row.delete("bearer_env");
      if (existing.info?.ref) draft.delete(existing.info.ref);
    } else {
      const names = new Set(entries.map((entry) => entry.name));
      let unique = name;
      for (let suffix = 2; names.has(unique); suffix++)
        unique = name + "-" + suffix;
      servers.add(
        new Document().createNode({
          name: unique,
          type: "http",
          url,
          ...(kind === "composio"
            ? { headers_env: { [header]: ref } }
            : { bearer_env: ref }),
        }),
      );
    }
    if (ref) draft.set(ref, secret);
    changed = true;
  }
}
