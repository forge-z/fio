// Adapted from pi-bot's scripts/setup-model.mjs (aggregator setup).
// Copyright (c) 2026 ForgeZ, MIT License.
import { Document, isMap, isSeq, type YAMLMap, YAMLSeq } from "yaml";
import { warnPiHttpMcp } from "./harnesses.js";
import { SECTION_END, sectionAction } from "./setup-menu.js";
import { newRef, secretKind } from "./secrets.js";
import {
  beginMcpOauthLogin,
  completeOauthPaste,
  executorOauthUrl,
  EXECUTOR_MCP_URL,
  McpOauthError,
  type OauthOptions,
} from "./mcp-oauth.js";

interface Input {
  ask: (label: string, fallback?: string) => Promise<string>;
  read: ReturnType<typeof import("./setup-input.js").setupInput>["read"];
}
const composioUrl = "https://connect.composio.dev/mcp";
const header = "x-consumer-api-key";
const providers = [
  { kind: "composio", label: "Composio API key", name: "composio" },
  { kind: "executor", label: "Executor API key", name: "executor" },
  {
    kind: "oauth",
    label: "Executor custom connection link + OAuth PKCE",
    name: "executor-oauth",
  },
] as const;

// A matching name alone could be a user's own server, including legacy env credentials.
function managed(row: unknown) {
  if (!isMap(row) || row.get("type") !== "http") return;
  const composio = row.get("url") === composioUrl;
  if (!composio && row.get("url") !== EXECUTOR_MCP_URL) return;
  const ref = composio
    ? row.getIn(["headers_env", header])
    : row.get("bearer_env");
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
  if (!info) return `${name || "unnamed"} (custom)`;
  const provider = providers.find((p) => p.kind === info.kind)!;
  return `${name || provider.name} (${provider.label})`;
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
  options: OauthOptions = {},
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
      return { index, info, label: serverLabel(row, info) };
    });
    console.log("\nMCP · " + botName);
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
      if (target.info) draft.delete(target.info.ref);
      changed = true;
      continue;
    }
    const selected = pickItem(providers, choice);
    if (!selected) {
      console.log(
        entries.length
          ? "Choose 1, 2, 3, r, b or s."
          : "Choose 1, 2, 3, b or s.",
      );
      continue;
    }
    const { kind, label, name } = selected;
    const existing = entries.find((entry) => entry.info?.kind === kind);
    const hidden = kind !== "oauth";
    const suffix = hidden
      ? ` (hidden${existing ? ", Enter to keep" : ""})`
      : existing
        ? " (Enter to keep)"
        : "";
    const value = (
      await io.read(
        `${label}${suffix}: `,
        hidden,
        false,
        hidden ? undefined : { publicUrl: publicConnection },
      )
    ).trim();
    if (!value || value === "b") continue;
    const secret = kind === "oauth" ? await signIn(io, value, options) : value;
    if (!secret) continue;
    if (
      (kind !== "oauth" && /[^!-~]/.test(secret)) ||
      Buffer.byteLength(secret) > 128 * 1024
    ) {
      console.log("Invalid credential.");
      continue;
    }
    const ref = newRef(kind, botName);
    if (existing?.info) {
      const row = servers.items[existing.index] as YAMLMap;
      row.setIn(
        kind === "composio" ? ["headers_env", header] : ["bearer_env"],
        ref,
      );
      draft.delete(existing.info.ref);
    } else {
      const names = new Set(
        servers.items.map((row) => (isMap(row) ? row.get("name") : undefined)),
      );
      let unique: string = name;
      for (let suffix = 2; names.has(unique); suffix++)
        unique = name + "-" + suffix;
      servers.add(
        new Document().createNode({
          name: unique,
          type: "http",
          ...(kind === "composio"
            ? { url: composioUrl, headers_env: { [header]: ref } }
            : { url: EXECUTOR_MCP_URL, bearer_env: ref }),
        }),
      );
    }
    draft.set(ref, secret);
    changed = true;
  }
}
