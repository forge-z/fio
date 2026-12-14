import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";

// Scheduled runs have a single delivery slot. Unlike interactive replies,
// progress before a tool or a new ACP message is not a deliverable result.
export class ScheduledOutput {
  text = "";
  denied = false;
  private messageId?: string;
  private failed = false;
  private pending = new Set<string>();

  get canBeSilent() {
    return !this.denied && !this.failed && !this.pending.size;
  }

  accept(update: SessionUpdate) {
    if (update.sessionUpdate === "agent_message_chunk") {
      if (update.messageId != null) {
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
    if (update.sessionUpdate === "tool_call") {
      this.text = "";
      this.messageId = undefined;
      this.pending.add(update.toolCallId);
    }
    if (
      update.status === "failed" ||
      (typeof update.rawOutput === "object" &&
        update.rawOutput !== null &&
        "isError" in update.rawOutput &&
        update.rawOutput.isError === true)
    )
      this.failed = true;
    if (update.status === "completed") this.pending.delete(update.toolCallId);
    else if (update.status === "pending" || update.status === "in_progress")
      this.pending.add(update.toolCallId);
  }
}
