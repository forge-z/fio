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

  constructor(cause: unknown) {
    super("Agent prompt failed. Details withheld to protect MCP credentials.");
    this.reason = acpFailureReason(cause);
  }
}

/** Never include agent messages, error data or request arguments. */
export function acpFailureReason(error: unknown) {
  if (error instanceof AgentPromptError) return error.reason;
  if (error instanceof AgentExited) return "agent exited or disconnected";
  if (error instanceof AgentTimeout) return "request timed out";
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
