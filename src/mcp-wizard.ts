// Adapted from pi-bot's scripts/setup-model.mjs (aggregator setup).
// Copyright (c) 2026 ForgeZ, MIT License.
import { Document, isMap, isSeq, type YAMLMap, YAMLSeq } from "yaml";
import { MCP_NAME, RESERVED_MCP_NAMES, validMcpUrl } from "./config.js";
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
  { kind: "custom", label: "Custom URL", name: "" },
] as const;

// A matching name alone could be a user's own server, including legacy env credentials.
function managed(row: unknown) {
  if (!isMap(row) || row.get("type") !== "http") return;
  const bearer = row.get("bearer_env");
  if (typeof bearer === "string" && secretKind(bearer) === "custom")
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
      if (target.info) draft.delete(target.info.ref);
      changed = true;
      continue;
    }
    const selected = pickItem(providers, choice);
    if (!selected) {
      console.log(
        entries.length
          ? "Choose 1, 2, 3, 4, r, b or s."
          : "Choose 1, 2, 3, 4, b or s.",
      );
      continue;
    }
    if (!botName) {
      console.log("Choose a bot name first.");
      continue;
    }
    const { kind, label } = selected;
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
    const optional =
      kind === "custom" && (!existing?.info || existing.url !== url);
    const hidden = kind !== "oauth";
    const hints = hidden ? ["hidden"] : [];
    if (optional) hints.push("Enter for no token");
    else if (existing) hints.push("Enter to keep");
    const suffix = hints.length ? ` (${hints.join(", ")})` : "";
    const value = (
      await io.read(
        `${kind === "custom" ? "Bearer token" : label}${suffix}: `,
        hidden,
        false,
        hidden ? undefined : { publicUrl: publicConnection },
      )
    ).trim();
    if (value === "b" || (!value && !optional)) continue;
    let secret = value;
    if (kind === "oauth") {
      const credential = await signIn(io, value, options);
      if (!credential) continue;
      secret = credential;
    } else if (kind === "custom" && value) {
      secret = JSON.stringify({ url, token: value });
    }
    if (
      (hidden && /[^!-~]/.test(value)) ||
      Buffer.byteLength(secret) > 128 * 1024
    ) {
      console.log("Invalid credential.");
      continue;
    }
    const ref = secret ? newRef(kind, botName) : undefined;
    if (existing) {
      const row = servers.items[existing.index] as YAMLMap;
      if (kind === "custom") row.set("url", url);
      if (ref)
        row.setIn(
          kind === "composio" ? ["headers_env", header] : ["bearer_env"],
          ref,
        );
      else row.delete("bearer_env");
      if (existing.info) draft.delete(existing.info.ref);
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
