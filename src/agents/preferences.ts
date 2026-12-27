import type { AcpAgent } from "./acp.js";
import {
  selector,
  SessionQuotaError,
  SessionSetupError,
  type Choices,
} from "./options.js";

/** Only an explicit, confirmed model change may discard an incompatible
 * saved effort. Adapter changes on resume must be visible and repairable. */
export async function configureChat(
  agent: AcpAgent,
  sessionId: string,
  defaults: Choices,
  saved: Choices,
  change?: Choices,
) {
  const next = { ...saved, ...change };
  const model = next.model ?? defaults.model;
  let effort = next.effort ?? defaults.effort;
  let warning = "";
  try {
    let configs = await agent.choose(sessionId, { model });
    const levels = selector(configs, "effort");
    if (
      effort !== undefined &&
      !levels?.values.includes(effort) &&
      next.model !== undefined &&
      (change?.model !== undefined || next.effort === undefined)
    ) {
      // A YAML effort for another model may not exist on this model.
      delete next.effort;
      const fallback = defaults.effort;
      const previous = effort;
      effort =
        fallback !== undefined && levels?.values.includes(fallback)
          ? fallback
          : undefined;
      // Some adapters leave an obsolete current value after a model
      // switch. Never send that combination or guess among alternatives.
      if (
        effort === undefined &&
        levels &&
        !levels.values.includes(levels.current)
      ) {
        if (levels.values.length !== 1)
          throw new SessionSetupError(
            "The agent did not provide a valid effort for this model.",
          );
        effort = levels.values[0];
      }
      warning = `Effort ${previous} is incompatible with ${model}. Using ${effort ?? levels?.current ?? "the agent's setting"}. Use /thinking to choose.`;
    }
    if (effort !== undefined)
      configs = await agent.choose(sessionId, { model, effort });
    return { configs, next, warning };
  } catch (error) {
    if (
      error instanceof SessionQuotaError ||
      !(error instanceof SessionSetupError)
    )
      throw error;
    throw new SessionSetupError(
      `${error.message} Model ${model ?? "(agent default)"}, effort ${effort ?? "(agent default)"}. Check /model or /thinking, or use /model reset to clear both chat choices.`,
    );
  }
}
