import { RequestError } from "@agentclientprotocol/sdk/unstable";

/** The process exited or the connection closed mid-request. */
export class AgentExited extends Error {
  constructor(detail: string) {
    super(`agent exited (${detail})`);
    this.name = "AgentExited";
  }
}

export class AgentTimeout extends Error {}

export class AgentPromptError extends Error {
  readonly reason: string;
  readonly emptyResponse: boolean;
  readonly quotaExceeded: boolean;

  constructor(cause: unknown) {
    super("Agent prompt failed. Details withheld to protect MCP credentials.");
    this.reason = acpFailureReason(cause);
    this.emptyResponse = isEmptyResponseError(cause);
    this.quotaExceeded = isQuotaExceededError(cause);
  }
}

/** ACP v1 unstable Quota exceeded. Never infer this from error text, HTTP
 * status, token counts or a provider-specific payload. */
export function isQuotaExceededError(error: unknown): boolean {
  if (error instanceof AgentPromptError) return error.quotaExceeded;
  return error instanceof RequestError && error.code === -32003;
}

export function isEmptyResponseError(error: unknown): boolean {
  // A reaction can complete an empty reply, never a structured quota failure.
  if (isQuotaExceededError(error)) return false;
  if (error instanceof AgentPromptError) return error.emptyResponse;
  if (!(error instanceof RequestError)) return false;
  if (error.data && typeof error.data === "object") {
    const kind = (error.data as Record<string, unknown>)[
      "cognition.ai/errorKind"
    ];
    if (kind === "empty_response") return true;
  }
  return /\bempty[_\s]?response\b/i.test(error.message);
}

/** Never include agent messages, error data or request arguments. */
export function acpFailureReason(error: unknown) {
  if (error instanceof AgentPromptError) return error.reason;
  if (error instanceof AgentExited) return "agent exited or disconnected";
  if (error instanceof AgentTimeout) return "request timed out";
  if (isEmptyResponseError(error)) return "agent returned an empty response";
  if (error instanceof RequestError) {
    switch (error.code) {
      case -32000:
        return "authentication required";
      case -32002:
        return "resource not found";
      case -32601:
        return "method not supported";
      case -32602:
        return "invalid parameters";
      case -32603:
        return "internal agent error";
      default:
        return "agent returned an error";
    }
  }
  return "ACP request failed";
}
