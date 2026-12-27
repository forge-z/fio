export const STEP_TIMEOUT_MS = 6 * 60_000;

export type SmokeStage = "switch" | "prompt";

export type SmokeTerminalCategory =
  "turn_failed" | "agent_crashed" | "switch_refused";

export class SmokeFailure extends Error {
  readonly category?: SmokeTerminalCategory;
  readonly stage?: SmokeStage;

  constructor(
    message: string,
    details?: { category?: SmokeTerminalCategory; stage?: SmokeStage },
  ) {
    super(message);
    this.name = "SmokeFailure";
    this.category = details?.category;
    this.stage = details?.stage;
  }
}

export interface SmokeOutboundReader {
  readonly sent: readonly string[];
  push(text: string): Promise<void>;
  flush(): Promise<void>;
  seen: number;
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const AGENT_CRASH =
  /^The agent stopped unexpectedly\. This turn failed and was not retried; send your message again if you still need it\.$/;

const TURN_FAILURES = [
  /^The agent could not run this turn \([\s\S]+\)\. It was not retried\.(?:\nThe harness reported a quota limit .*)?$/,
  /^\(The agent finished without a reply\.\)$/,
  /(?:^|\n\n)\(The agent stopped: [^)\n]+\.\)$/,
];

const SWITCH_REFUSALS = [
  /^Harness switch failed\b/,
  /^Harness command failed\b/,
  /^Harness changes (?:are available only|require)\b/,
  /^In Telegram, \/harness is available only\b/,
  /^Usage: \/harness\b/,
  /^Harness (?!switched to\b)[^\n]+? (?:did not|could not|rejected|does not|exited|failed)\b/,
  /^Unknown harness\b/,
  /^Unknown [^\n]+ account\. Available:/,
  /^Unknown bot\.$/,
  /^Multiple [^\n]+ accounts are configured\./,
  /^No named [^\n]+ account is configured\./,
  /^Ambiguous harness account name\./,
  /^Use a harness-first selector\b/,
  /^Use --legacy with a harness name only\b/,
  /^Already using [^\n]+\.$/,
  /^A harness switch is already in progress\.$/,
  /^The bot is busy\. Wait for running turns and tasks to finish, or use \/stop, then retry\.$/,
  /^Authentication required\b/,
  /^MCP check failed\b/,
  /^pi-acp \S+ does not forward MCP servers,/,
  /^Managed profiles unavailable\./,
  /^Cannot read the configuration\./,
  /^This bot's agent\.env has custom variables\b/,
  /^Expand YAML aliases before switching harnesses\.$/,
  /^The switched configuration would be invalid\./,
  /^Could not save the current harness defaults\./,
  /^The configuration changed during the switch\./,
  /^Saved the switch to [^\n]+, but the running Fio did not confirm the restart\./,
];

const TERMINAL_LABEL: Record<SmokeTerminalCategory, string> = {
  turn_failed: "terminal turn failure",
  agent_crashed: "agent crashed",
  switch_refused: "harness switch refused",
};

/** Classifies terminal Fio/relay outbound messages into fixed secret-free categories. */
export function classifyTerminalOutbound(
  text: string,
): SmokeTerminalCategory | undefined {
  if (AGENT_CRASH.test(text)) return "agent_crashed";
  if (TURN_FAILURES.some((pattern) => pattern.test(text))) return "turn_failed";
  if (SWITCH_REFUSALS.some((pattern) => pattern.test(text)))
    return "switch_refused";
  return undefined;
}

/** Formats a fixed, secret-free failure message with step label, stage and category. */
export function formatTerminalFailure(
  label: string,
  stage: SmokeStage,
  category: SmokeTerminalCategory,
): string {
  return `${label} [${stage}]: ${TERMINAL_LABEL[category]} (${category}).`;
}

/** Waits for a matching outbound text and answers allowed approvals once. */
export async function expectSmokeOutbound(
  reader: SmokeOutboundReader,
  match: RegExp,
  label: string,
  stage: SmokeStage,
): Promise<string> {
  const now = reader.now ?? Date.now;
  const sleep =
    reader.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + (reader.timeoutMs ?? STEP_TIMEOUT_MS);
  const pollMs = reader.pollMs ?? 200;
  for (;;) {
    while (reader.seen < reader.sent.length) {
      const text = reader.sent[reader.seen++];
      const category = classifyTerminalOutbound(text);
      if (category) {
        const message = formatTerminalFailure(label, stage, category);
        throw new SmokeFailure(message, { category, stage });
      }
      if (/Reply with the number, or \/stop\./.test(text)) {
        const allowed = /smoke_proof|memory_search|memory_read/i.test(text);
        const line = text
          .split("\n")
          .find((l) => /^\d+\. .*allow/i.test(l) && !/always/i.test(l));
        if (!allowed || !line) {
          await reader.push("/stop");
          const message = `unexpected approval during ${label} [${stage}].`;
          throw new SmokeFailure(message, { stage });
        }
        await reader.push(line.split(".")[0]);
        continue;
      }
      if (match.test(text)) return text;
    }
    if (now() > deadline) {
      const message = `timed out during ${label} [${stage}].`;
      throw new SmokeFailure(message, { stage });
    }
    await reader.flush();
    await sleep(pollMs);
  }
}
