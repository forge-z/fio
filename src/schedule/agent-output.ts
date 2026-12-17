import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function toolKind(kind: string | undefined | null) {
  return kind &&
    /^(?:read|edit|execute|delete|move|search|fetch|think|switch_mode|other)$/.test(
      kind,
    )
    ? kind
    : undefined;
}

export class ScheduledOutput {
  text = "";
  denied = false;
  private messageId?: string;
  private progressIds = new Set<string>();
  private pending = new Set<string>();
  private seen = new Set<string>();
  private failedTool?: string;
  private lastTool?: {
    id: string;
    kind: string;
    startedAt?: number;
    endedAt?: number;
  };

  get lastFailedTool() {
    return this.failedTool;
  }

  lastToolTiming() {
    const tool = this.lastTool;
    if (tool?.startedAt === undefined) return "";
    const ms = Math.round((tool.endedAt ?? performance.now()) - tool.startedAt);
    return ` Last tool: ${tool.kind} (${ms} ms${tool.endedAt === undefined ? ", still running" : ""}).`;
  }

  private boundary() {
    if (this.messageId !== undefined) this.progressIds.add(this.messageId);
    this.text = "";
    this.messageId = undefined;
  }

  accept(update: SessionUpdate) {
    if (update.sessionUpdate === "agent_thought_chunk") {
      this.boundary();
      return;
    }
    if (update.sessionUpdate === "agent_message_chunk") {
      const id = update.messageId ?? undefined;
      if (this.pending.size || (id !== undefined && this.progressIds.has(id))) {
        if (id !== undefined) this.progressIds.add(id);
        return;
      }
      if (this.messageId !== id) this.boundary();
      this.messageId = id;
      if (update.content.type === "text") this.text += update.content.text;
      return;
    }
    if (
      update.sessionUpdate !== "tool_call" &&
      update.sessionUpdate !== "tool_call_update"
    )
      return;

    const id = update.toolCallId;
    const start =
      update.sessionUpdate === "tool_call" ||
      update.status === "pending" ||
      update.status === "in_progress";
    const terminal =
      update.status === "failed" || update.status === "completed";
    if (!this.seen.has(id) && (start || terminal)) {
      this.seen.add(id);
      this.boundary();
      if (!terminal) this.pending.add(id);
      this.lastTool = {
        id,
        kind: toolKind(update.kind) ?? "other",
        startedAt: terminal ? undefined : performance.now(),
      };
    }
    if (terminal) {
      this.pending.delete(id);
      if (this.lastTool?.id === id) this.lastTool.endedAt ??= performance.now();
    }
    if (update.status === "failed")
      this.failedTool =
        toolKind(update.kind) ??
        (this.lastTool?.id === id ? this.lastTool.kind : "other");

    const result = record(update.rawOutput);
    const wrapped = Object.hasOwn(result, "error") ? record(result.result) : {};
    const hook = record(update._meta?.claudeCode);
    this.denied ||=
      hook.nonExecutionKind === "user-rejected" ||
      [
        result,
        result.structuredContent,
        result.details,
        wrapped,
        wrapped.structuredContent,
        hook.toolResponse,
      ].some((value) => {
        const v = record(value);
        return v.denied === true || v.permissionDenied === true;
      });
  }
}
