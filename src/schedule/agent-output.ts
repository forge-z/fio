import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";

// Only inspect explicit outcome flags on the tool result and its MCP
// structuredContent. Arbitrary text and nested resource data are opaque.
function unsuccessful(value: unknown) {
  if (!value || typeof value !== "object") return false;
  return (
    ("isError" in value && value.isError === true) ||
    ("partial" in value && value.partial === true) ||
    ("success" in value && value.success === false) ||
    ("ok" in value && value.ok === false)
  );
}

// Scheduled runs have a single delivery slot. Unlike interactive replies,
// progress before a tool or a new ACP message is not a deliverable result.
export class ScheduledOutput {
  text = "";
  denied = false;
  mayHaveExternalEffects = false;
  private messageId?: string;
  private progressIds = new Set<string>();
  private failed = false;
  private pending = new Set<string>();

  get canBeSilent() {
    return !this.denied && !this.failed && !this.pending.size;
  }

  accept(update: SessionUpdate) {
    if (update.sessionUpdate === "agent_message_chunk") {
      // A later completion cannot turn progress into a final answer.
      if (this.pending.size) {
        if (update.messageId != null) this.progressIds.add(update.messageId);
        return;
      }
      if (update.messageId != null) {
        if (this.progressIds.has(update.messageId)) return;
        if (this.messageId !== undefined && this.messageId !== update.messageId)
          this.text = "";
        this.messageId = update.messageId;
      }
      if (update.content.type === "text") this.text += update.content.text;
      return;
    }
    if (
      update.sessionUpdate !== "tool_call" &&
      update.sessionUpdate !== "tool_call_update"
    )
      return;
    // Updates may omit the kind already reported for an open call.
    if (
      update.kind !== "read" &&
      (update.sessionUpdate === "tool_call" ||
        update.kind != null ||
        !this.pending.has(update.toolCallId))
    )
      this.mayHaveExternalEffects = true;
    if (
      update.sessionUpdate === "tool_call" ||
      update.status === "pending" ||
      update.status === "in_progress"
    ) {
      if (this.messageId !== undefined) this.progressIds.add(this.messageId);
      this.text = "";
      this.messageId = undefined;
      this.pending.add(update.toolCallId);
    }
    if (
      update.status === "failed" ||
      unsuccessful(update.rawOutput) ||
      (typeof update.rawOutput === "object" &&
        update.rawOutput !== null &&
        "structuredContent" in update.rawOutput &&
        unsuccessful(update.rawOutput.structuredContent))
    )
      this.failed = true;
    if (update.status === "completed") this.pending.delete(update.toolCallId);
  }
}
