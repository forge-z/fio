import * as acp from "@agentclientprotocol/sdk/unstable";
import type { AgentConfig } from "../config.js";
import { acpFailureReason, isQuotaExceededError } from "./errors.js";

/** A local setup failure must never trigger the relay's missing-session fallback. */
export class SessionSetupError extends Error {}

/** Terminal, not a missing session or a reason to discard model choices.
 * Only the private owner advisory should identify the quota signal. */
export class SessionQuotaError extends SessionSetupError {
  constructor(stage: "setup" | "handoff" = "setup") {
    super(
      stage === "handoff"
        ? "Handoff failed. Fio kept the current session."
        : "The harness could not prepare the session.",
    );
  }
}

export class AgentSessionError extends SessionSetupError {
  readonly reason: string;

  constructor(cause: unknown) {
    super(
      "Agent could not open the session. Check MCP configuration and agent authentication.",
    );
    this.reason = acpFailureReason(cause);
  }
}

/** Only Fio's fixed choice diagnostics may be shown in guided setup. */
export class ChoiceError extends SessionSetupError {}

export type Choices = Pick<AgentConfig, "model" | "effort">;
export const fields = ["model", "effort"] as const;

export function selector(
  options: acp.SessionConfigOption[],
  field: keyof Choices,
) {
  const category = field === "model" ? "model" : "thought_level";
  const matches = options.filter(
    (option) => (option.category ?? option.id) === category,
  );
  const option = matches[0];
  if (
    matches.length !== 1 ||
    option.type !== "select" ||
    !option.id ||
    /permission|approval|sandbox|auto.?approve|bypass|(^|[^a-z])mode($|[^a-z])/i.test(
      option.id,
    ) ||
    options.some((other) => other !== option && other.id === option.id)
  )
    return;
  const items = option.options.flatMap((item) =>
    "options" in item ? item.options : [item],
  );
  const values = items.map((item) => item.value);
  return { id: option.id, current: option.currentValue, values, items };
}

export async function applyChoices(
  options: acp.SessionConfigOption[],
  choices: Choices,
  set: (configId: string, value: string) => Promise<acp.SessionConfigOption[]>,
) {
  const verify = (field: keyof Choices) => {
    if (
      choices[field] !== undefined &&
      selector(options, field)?.current !== choices[field]
    )
      throw new ChoiceError(
        `Requested ${field} was not confirmed by the agent.`,
      );
  };
  // Setting the model can replace the effort selector, including its id.
  for (const field of fields) {
    const value = choices[field];
    if (value === undefined) continue;
    const option = selector(options, field);
    if (!option?.values.includes(value))
      throw new ChoiceError(
        `Requested ${field} is not advertised by this agent session. Check fio setup agent.`,
      );
    if (option.current === value) continue;
    try {
      options = await set(option.id, value);
    } catch (error) {
      if (isQuotaExceededError(error)) throw new SessionQuotaError();
      const failure =
        error instanceof acp.RequestError ? "was rejected" : "could not be set";
      throw new ChoiceError(
        `Requested ${field} ${failure} (${acpFailureReason(error)}).`,
      );
    }
    verify(field);
    if (field === "effort") verify("model");
  }
  return options;
}
