import { dirname, resolve, isAbsolute } from "node:path";
import type { AgentConfig } from "../config.js";

export type Provider = "pi" | "codex" | "claude";

const reviewFailures = {
  authentication:
    "Authentication failed. Check the reviewer CLI's login or API key.",
  configuration: "The reviewer's isolation settings are no longer compatible.",
  launch: "The reviewer executable could not be started or contacted.",
  output: "The reviewer did not return a valid text-only result.",
  limit: "The reviewer exceeded the output limit.",
  timeout: "The reviewer timed out.",
  execution:
    "The reviewer exited unsuccessfully. Check its login and model configuration.",
  storage: "Fio could not save the review result.",
} as const;

export class ReviewFailure extends Error {
  constructor(reason: keyof typeof reviewFailures) {
    super("Memory harness failed.");
    this.detail = reviewFailures[reason];
  }

  readonly detail: string;
}

// Only accept ACP restrictions also enforced by the isolated CLI. Unknown
// settings may select a provider, profile or endpoint that review would skip.
function restrictiveConfig(raw: string) {
  try {
    const config = JSON.parse(raw);
    if (!config || typeof config !== "object" || Array.isArray(config))
      return false;
    return Object.entries(config).every(([key, value]) => {
      if (key === "sandbox_mode") return value === "read-only";
      if (key === "approval_policy") return value === "never";
      if (key === "web_search") return value === "disabled";
      if (!value || typeof value !== "object" || Array.isArray(value))
        return false;
      if (key === "mcp_servers") return !Object.keys(value).length;
      return (
        key === "features" &&
        Object.entries(value).every(
          ([name, enabled]) =>
            enabled === false && disabledFeatures.includes(name),
        )
      );
    });
  } catch {
    return false;
  }
}

const disabledFeatures = [
  "shell_tool",
  "unified_exec",
  "apply_patch_freeform",
  "request_permissions_tool",
  "plugins",
  "apps",
  "skill_mcp_dependency_install",
  "memories",
  "multi_agent",
  "js_repl",
  "hooks",
  "image_generation",
  "view_image",
];

export function supportsCodexReview(
  agent: AgentConfig,
  env: Record<string, string>,
) {
  return [agent.env, env].every((source) =>
    Object.entries(source).every(([key, value]) => {
      if (key === "CODEX_CONFIG") return restrictiveConfig(value);
      // Only the preset's unused optional key is compatible with profile login.
      if (key === "OPENAI_API_KEY")
        return (
          source === agent.env &&
          value === "${OPENAI_API_KEY}" &&
          env.OPENAI_API_KEY === undefined
        );
      if (key === "CODEX_HOME")
        return (
          !!value?.trim() &&
          !!env.CODEX_HOME?.trim() &&
          isAbsolute(env.CODEX_HOME) &&
          (!env.HOME || resolve(env.CODEX_HOME) !== resolve(env.HOME)) &&
          !/\0|\$\{/.test(env.CODEX_HOME)
        );
      return !/^(?:CODEX|OPENAI|AZURE_OPENAI)_/i.test(key);
    }),
  );
}

// Bare review cannot safely drop provider routing while retaining credentials.
// Check the configuration too, since an unresolved reference can be absent from env.
export function supportsClaudeReview(
  agent: AgentConfig,
  env: Record<string, string>,
) {
  return (
    !!agent.env.ANTHROPIC_API_KEY?.trim() &&
    !!env.ANTHROPIC_API_KEY &&
    !/\s|\0|\$\{/.test(env.ANTHROPIC_API_KEY) &&
    (agent.effort === undefined ||
      ["low", "medium", "high", "max"].includes(agent.effort)) &&
    ![agent.env, env].some((source) =>
      Object.keys(source).some((key) =>
        /^(?:ANTHROPIC_.*BASE_URL$|CLAUDE_CODE_USE_)/.test(key),
      ),
    )
  );
}

export function invocation(
  provider: Provider,
  agent: AgentConfig,
  env: Record<string, string>,
  cwd: string,
  profile?: string,
) {
  if (provider === "pi") {
    const filtered: Record<string, string> = { PI_SKIP_VERSION_CHECK: "1" };
    for (const key of [
      "PATH",
      "HOME",
      "PI_CODING_AGENT_DIR",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GEMINI_API_KEY",
      "OPENROUTER_API_KEY",
    ])
      if (env[key] !== undefined) filtered[key] = env[key];
    return {
      env: filtered,
      args: [
        "--no-tools",
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--no-session",
        "--print",
      ],
    };
  }
  const clean: Record<string, string> = {
    HOME: cwd,
    TMPDIR: cwd,
    PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
  };
  const model = agent.model ? ["--model", agent.model] : [];
  if (provider === "claude") {
    if (!supportsClaudeReview(agent, env)) return;
    clean.CLAUDE_CONFIG_DIR = cwd;
    // Bare mode accepts explicit provider authentication only.
    clean.ANTHROPIC_API_KEY = env.ANTHROPIC_API_KEY;
    return {
      env: clean,
      args: [
        "--bare",
        "--print",
        "--verbose",
        "--output-format",
        "stream-json",
        "--tools",
        "",
        "--permission-mode",
        "dontAsk",
        "--strict-mcp-config",
        "--mcp-config",
        '{"mcpServers":{}}',
        "--disable-slash-commands",
        "--no-session-persistence",
        "--setting-sources",
        "",
        "--max-turns",
        "1",
        ...model,
        ...(agent.effort ? ["--effort", agent.effort] : []),
      ],
    };
  }
  if (!supportsCodexReview(agent, env)) return;
  // The CLI owns its login. Ignore profile configuration, disable project
  // documents and memory, and never import the user's shell environment.
  clean.CODEX_HOME = profile || cwd;
  const settings = [
    'approval_policy="never"',
    'web_search="disabled"',
    ...disabledFeatures.map((name) => `features.${name}=false`),
    "features.skip_host_skill_discovery=true",
    "suppress_unstable_features_warning=true",
    'shell_environment_policy.inherit="none"',
    "project_doc_max_bytes=0",
    "mcp_servers={}",
    'developer_instructions=""',
    ...(agent.effort
      ? ["model_reasoning_effort=" + JSON.stringify(agent.effort)]
      : []),
  ];
  return {
    env: clean,
    args: [
      "exec",
      "--ignore-user-config",
      "--ephemeral",
      "--json",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      ...model,
      ...settings.flatMap((s) => ["-c", s]),
      "-",
    ],
  };
}

function empty(list: unknown) {
  return Array.isArray(list) && !list.length;
}

// Accept one completed text turn. Unknown events, tool attempts, refusals,
// trailing output and truncated streams all invalidate the entire answer.
export function completed(
  provider: Provider,
  stdout: string,
): string | undefined {
  if (provider === "pi") return stdout;
  const events = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const first = events.shift(),
    last = events.pop();
  if (provider === "codex") {
    if (
      first?.type !== "thread.started" ||
      typeof first.thread_id !== "string" ||
      events.shift()?.type !== "turn.started" ||
      last?.type !== "turn.completed"
    )
      return;
    const message = events.pop();
    if (
      message?.type !== "item.completed" ||
      message.item?.type !== "agent_message" ||
      typeof message.item.text !== "string"
    )
      return;
    if (
      events.some(
        (e) => e.type !== "item.completed" || e.item?.type !== "reasoning",
      )
    )
      return;
    return message.item.text;
  }
  if (
    first?.type !== "system" ||
    first.subtype !== "init" ||
    ![first.tools, first.plugins, first.mcp_servers, first.skills].every(
      empty,
    ) ||
    last?.type !== "result" ||
    last.subtype !== "success" ||
    last.is_error !== false ||
    !empty(last.permission_denials) ||
    typeof last.result !== "string"
  )
    return;
  const assistant = events[0];
  const content = assistant?.message?.content;
  if (
    events.length !== 1 ||
    assistant?.type !== "assistant" ||
    assistant.error ||
    assistant.message?.stop_reason !== "end_turn" ||
    !Array.isArray(content) ||
    content.length !== 1 ||
    content[0].type !== "text" ||
    content[0].text !== last.result
  )
    return;
  return last.result;
}
