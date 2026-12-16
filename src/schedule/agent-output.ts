import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";
import { ReportGuard } from "./unverified.js";

type Tool = Extract<
  SessionUpdate,
  { sessionUpdate: "tool_call" | "tool_call_update" }
>;
type Issue =
  | "execution failed"
  | "partial result"
  | "result rejected"
  | "permission denied";
type Call = {
  kind?: Tool["kind"];
  terminal: boolean;
  issue?: Issue;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function issue(value: unknown): Issue | undefined {
  const v = record(value);
  if (v.denied === true || v.permissionDenied === true)
    return "permission denied";
  if (
    v.partial === true ||
    v.redacted === true ||
    v.incomplete === true ||
    v.truncated === true ||
    record(v.truncation).truncated === true
  )
    return "partial result";
  if (
    v.isError === true ||
    v.success === false ||
    v.ok === false ||
    [v.exitCode, v.exit_code].some(
      (code) => typeof code === "number" && code !== 0,
    )
  )
    return "result rejected";
}

export class ScheduledOutput {
  text = "";
  denied = false;
  private hasNonText = false;
  private messageId?: string;
  private progressIds = new Set<string>();
  private pending = new Set<string>();
  private calls = new Map<string, Call>();
  private guard = new ReportGuard();

  get mayHaveExternalEffects() {
    for (const call of this.calls.values())
      if (call.kind !== "read") return true;
    return false;
  }

  get terminalFailure() {
    if (this.denied) return "Scheduled tool: permission denied.";
    const [id] = this.pending;
    if (id !== undefined)
      return this.describe(this.calls.get(id)!, "execution unfinished");
  }

  get adverseResult() {
    for (const call of this.calls.values())
      if (call.issue) return this.describe(call, call.issue);
  }

  private describe(call: Call, issue: string) {
    const kind = call.kind;
    const label =
      kind &&
      ["read", "edit", "execute", "delete", "move", "search", "fetch"].includes(
        kind,
      )
        ? kind + " tool"
        : "tool";
    return `Scheduled ${label}: ${issue}.`;
  }

  canPreserve(task: string, prompt: string, final: string) {
    return !this.hasNonText && this.guard.allows(task, prompt, final);
  }

  private boundary() {
    this.guard.progress(this.text);
    this.text = "";
    this.hasNonText = false;
    this.messageId = undefined;
  }

  accept(update: SessionUpdate) {
    if (update.sessionUpdate === "agent_thought_chunk") {
      if (this.messageId !== undefined) this.progressIds.add(this.messageId);
      this.boundary();
      if (update.content.type === "text")
        this.guard.progress(update.content.text);
      return;
    }
    if (update.sessionUpdate === "agent_message_chunk") {
      const id = update.messageId ?? undefined;
      if (this.pending.size || (id !== undefined && this.progressIds.has(id))) {
        if (id !== undefined) this.progressIds.add(id);
        if (update.content.type === "text")
          this.guard.progress(update.content.text);
        return;
      }
      if (this.messageId !== id) {
        if (this.messageId !== undefined) this.progressIds.add(this.messageId);
        this.boundary();
      }
      this.messageId = id;
      if (update.content.type === "text") this.text += update.content.text;
      else this.hasNonText = true;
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
    let call = this.calls.get(id);
    if (!call && (start || terminal)) {
      call = { kind: update.kind, terminal: false };
      this.calls.set(id, call);
      if (this.messageId !== undefined) this.progressIds.add(this.messageId);
      this.boundary();
      if (!terminal) this.pending.add(id);
    }

    const result = record(update.rawOutput);
    const wrapped = Object.hasOwn(result, "error") ? record(result.result) : {};
    // Keep the explicit authorization signals from Claude's ACP v1 hook.
    const hook = record(update._meta?.claudeCode);
    const issues = [
      result,
      result.structuredContent,
      result.details,
      wrapped,
      wrapped.structuredContent,
      hook.toolResponse,
    ].map(issue);
    if (
      issues.includes("permission denied") ||
      hook.nonExecutionKind === "user-rejected"
    )
      this.denied = true;
    const problem =
      issues.find((value) => value !== undefined) ??
      (result.error != null && result.error !== false && result.error !== ""
        ? "result rejected"
        : undefined);
    this.guard.tool(update, update.status === "failed" || !!problem);
    if (!call) {
      if (!problem) return;
      call = { kind: update.kind, terminal: false };
      this.calls.set(id, call);
      this.pending.add(id);
      if (this.messageId !== undefined) this.progressIds.add(this.messageId);
      this.boundary();
    }
    if (update.kind != null && call.kind !== "other")
      call.kind =
        call.kind && call.kind !== update.kind ? "other" : update.kind;
    call.issue ??= update.status === "failed" ? "execution failed" : problem;
    if (terminal) {
      call.terminal = true;
      this.pending.delete(id);
    } else if (!call.terminal && start) this.pending.add(id);
  }
}
