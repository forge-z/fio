import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";

type Tool = Extract<
  SessionUpdate,
  { sessionUpdate: "tool_call" | "tool_call_update" }
>;
type Issue =
  | "ambiguous call ID"
  | "execution failed"
  | "partial result"
  | "result rejected"
  | "permission denied";
type Call = {
  start: number;
  end?: number;
  label: string;
  eligible: boolean;
  key?: string;
  issue?: Issue;
  success?: boolean;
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
  if (v.isError === true || v.success === false || v.ok === false)
    return "result rejected";
}

// @openma/pi-acp 0.1.9: pending arguments are streamed fragments. Only
// onToolStart supplies execution args and the resolved location. Never infer
// identity from a title, or generalize this native contract to MCP tools.
function readKey(update: Tool) {
  const input = record(update.rawInput);
  const { path, offset, limit } = input;
  const location = update.locations?.[0]?.path;
  if (
    !location ||
    update.locations?.length !== 1 ||
    typeof path !== "string" ||
    !/^[a-zA-Z0-9_./-]+$/.test(path) ||
    !path
      .split("/")
      .every(
        (part) =>
          !["redacted", "masked", "hidden", "filtered", "omitted"].includes(
            part.toLowerCase(),
          ),
      ) ||
    !location.startsWith("/") ||
    !(path.startsWith("/")
      ? location === path
      : location.endsWith("/" + path) && resolve(location) === location) ||
    Object.keys(input).some((k) => !["path", "offset", "limit"].includes(k)) ||
    [offset, limit].some(
      (n) =>
        n !== undefined &&
        !(typeof n === "number" && Number.isSafeInteger(n) && n > 0),
    )
  )
    return;
  return createHash("sha256")
    .update(JSON.stringify([location, path, offset, limit]))
    .digest("hex");
}
function label(kind: Tool["kind"]) {
  switch (kind) {
    case "read":
    case "edit":
    case "execute":
    case "delete":
    case "move":
    case "search":
    case "fetch":
      return kind + " tool";
    default:
      return "tool";
  }
}

// Scheduled runs have a single delivery slot. Unlike interactive replies,
// progress before a tool or a new ACP message is not a deliverable result.
export class ScheduledOutput {
  text = "";
  denied = false;
  mayHaveExternalEffects = false;
  private messageId?: string;
  private progressIds = new Set<string>();
  private calls = new Map<string, Call>();
  private sequence = 0;
  private nativeReads = false;
  setAdapter(info?: { name: string; version: string } | null) {
    this.nativeReads =
      info?.name === "openma-pi-acp" && info.version === "0.1.9";
  }

  get diagnostic() {
    if (this.denied) return "Scheduled tool: permission denied.";
    const successes = new Map<string, number>();
    for (const call of this.calls.values())
      if (call.success && call.eligible && call.key && !call.issue)
        successes.set(call.key, call.start);
    for (const [id, call] of this.calls) {
      if (this.pending.has(id))
        return `Scheduled ${call.label}: execution unfinished.`;
      if (!call.issue) continue;
      if (
        call.issue === "execution failed" &&
        call.eligible &&
        call.key &&
        (successes.get(call.key) ?? 0) > (call.end ?? Infinity)
      )
        continue;
      return `Scheduled ${call.label}: ${call.issue}.`;
    }
  }
  private pending = new Set<string>();

  get canBeSilent() {
    return !this.diagnostic;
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

    const id = update.toolCallId;
    const step = ++this.sequence;
    const initial = update.sessionUpdate === "tool_call";
    let call = this.calls.get(id);
    if (!call) {
      call = {
        start: step,
        label: label(update.kind),
        eligible:
          this.nativeReads &&
          initial &&
          !!id.trim() &&
          update.name === "read" &&
          update.kind === "read",
      };
      this.calls.set(id, call);
    } else if (initial || call.end !== undefined) {
      call.eligible = false;
      if (initial) call.issue ??= "ambiguous call ID";
    }
    if (
      (update.kind != null && update.kind !== "read") ||
      call.label !== "read tool"
    )
      this.mayHaveExternalEffects = true;
    if (
      update._meta != null ||
      (update.name != null && update.name !== "read") ||
      (update.kind != null && update.kind !== "read")
    )
      call.eligible = false;
    if (update.status === "in_progress" && call.eligible) {
      const key = readKey(update);
      if (!key || call.key) call.eligible = false;
      else call.key = key;
    } else if (
      call.key &&
      (update.rawInput !== undefined ||
        update.locations != null ||
        update.status === "pending")
    )
      call.eligible = false;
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

    const result = record(update.rawOutput);
    const problem =
      issue(result) ?? issue(result.structuredContent) ?? issue(result.details);
    if (problem) call.issue = problem;
    if (result.redacted === true || result._meta != null) call.eligible = false;
    if (update.status === "failed" || update.status === "completed") {
      this.pending.delete(id);
      call.end = step;
      if (update.status === "failed") call.issue ??= "execution failed";
      else
        call.success =
          (result.structuredContent === undefined ||
            typeof result.structuredContent === "string") &&
          Array.isArray(result.content) &&
          result.content.length > 0 &&
          result.content.every(
            (item) =>
              record(item).type === "text" &&
              typeof record(item).text === "string",
          ) &&
          Object.keys(result).every((k) =>
            ["content", "details", "isError", "structuredContent"].includes(k),
          );
    }
  }
}
