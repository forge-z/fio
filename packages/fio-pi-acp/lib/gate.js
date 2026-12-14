// Pi extension that asks the ACP client before every MCP tool call. Pi has
// no approval of its own and `@openma/pi-acp` adds none, so without this
// gate MCP tools run unasked. Only an explicit "Allow" runs the call; a
// denial, a cancellation, a timeout, a missing UI or an error blocks it.

export const ALLOW = "Allow";
export const DENY = "Deny";

/** Pi's MCP resource tools, which also reach the configured MCP servers. */
const RESOURCE_TOOLS = new Set([
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);

/** @param {unknown} name */
export function isMcpTool(name) {
  return (
    typeof name === "string" &&
    (name.startsWith("mcp__") || RESOURCE_TOOLS.has(name))
  );
}

const MAX_INPUT = 300;

/** @param {{ toolName: string, input?: unknown }} event */
export function approvalTitle(event) {
  let input = "";
  try {
    input = JSON.stringify(event.input ?? {}) ?? "";
  } catch {
    input = "(input not shown)";
  }
  if (input.length > MAX_INPUT) input = input.slice(0, MAX_INPUT) + "…";
  return `MCP tool ${event.toolName} ${input}`.trim();
}

/**
 * Decides one `tool_call` event. Returns undefined to run the call.
 * @param {{ toolName: string, input?: unknown }} event
 * @param {{ hasUI?: boolean, signal?: AbortSignal, ui?: { select: Function } }} ctx
 * @returns {Promise<undefined | { block: true, reason: string }>}
 */
export async function decide(event, ctx) {
  if (!isMcpTool(event?.toolName)) return undefined;
  const blocked = {
    block: /** @type {const} */ (true),
    reason: `${event.toolName} was not approved; it did not run.`,
  };
  if (!ctx?.hasUI || typeof ctx.ui?.select !== "function") return blocked;
  if (ctx.signal?.aborted) return blocked;
  let choice;
  try {
    choice = await ctx.ui.select(approvalTitle(event), [ALLOW, DENY], {
      signal: ctx.signal,
      blockedKind: "permission",
    });
  } catch {
    return blocked;
  }
  return choice === ALLOW && !ctx.signal?.aborted ? undefined : blocked;
}

/**
 * The extension factory, for `extensionFactories`.
 * @param {{ on: (event: string, handler: Function) => void }} pi
 */
export function fioApprovalGate(pi) {
  pi.on("tool_call", decide);
}
