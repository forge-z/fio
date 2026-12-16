import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";
import { safeMemoryText } from "../memory/extract.js";

type Tool = Extract<
  SessionUpdate,
  { sessionUpdate: "tool_call" | "tool_call_update" }
>;
const limit = 256 * 1024;
const compact = (text: string) =>
  text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
const tokens = (text: string) =>
  text.normalize("NFKC").match(/[\p{L}\p{N}_-]+/gu) ?? [];
const privateInstruction =
  /(?:offtherecord|nomemory|keep(?:this|it|that)private|(?:donot|dont|never)(?:store|save|record|retain|remember|memorize|log)|soentrenos|(?:nao|nunca|sem)(?:guardar?|salvar?|grav[ae]r?|registr[ae]r?|memoriza[er]|armazena[er]))/u;

export const unverifiedReport = (report: string) =>
  "⚠️ Some operations failed or returned incomplete results. The following report is unverified.\n\n" +
  report;
export const withheldReport =
  "Some operations failed or returned incomplete results. The unverified report was withheld for privacy or safety.";

// Tool data and progress are exclusion evidence, never report content.
export class ReportGuard {
  private used = 0;
  private sources: string[] = [];
  private diagnostics: string[] = [];
  private raw: string[] = [];
  private displayed: string[] = [];
  private sequence: string[] = [];

  private observe(text: string, diagnostic: boolean) {
    if (!text || this.used > limit) return;
    this.used += text.length;
    if (this.used > limit) return;
    this.sources.push(text);
    if (diagnostic || !safeMemoryText(text)) this.diagnostics.push(text);
  }

  progress(text: string) {
    this.observe(text, true);
    if (text && this.used <= limit) this.sequence.push(text);
  }

  tool(event: Tool, adverse: boolean) {
    if (this.used > limit) return;
    const inspect = (
      value: unknown,
      diagnostic = false,
      lane?: string[],
      depth = 0,
    ) => {
      if (value == null || this.used > limit) return;
      if (depth > 15) {
        this.used = limit + 1;
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) inspect(item, diagnostic, lane, depth + 1);
      } else if (typeof value === "object") {
        for (const [key, field] of Object.entries(value)) {
          if (key === "type" && typeof field === "string") continue;
          inspect(field, diagnostic || !safeMemoryText(key), lane, depth + 1);
        }
      } else if (typeof value === "string" || typeof value === "number") {
        this.observe(String(value), diagnostic);
        if (lane && value !== "" && this.used <= limit) {
          lane.push(String(value));
          this.sequence.push(String(value));
        }
      }
    };
    inspect(event.rawInput);
    inspect(event.rawOutput, adverse, this.raw);
    inspect(event.content, adverse, this.displayed);
    inspect(event._meta, adverse);
    inspect(event.locations);
    inspect(event.title, adverse);
  }

  allows(task: string, prompt: string, report: string) {
    const body = report.normalize("NFKC");
    if (
      this.used > limit ||
      body.length > limit ||
      body.split("\n", 257).length > 256 ||
      !safeMemoryText(task) ||
      !safeMemoryText(body) ||
      /^\[routine\](?:\s|$)/iu.test(body) ||
      /<\/?[a-z][^>]*>|^```|^\s*(?:Traceback \(|\S*(?:Error|Exception):|at \S+ \(.*:\d+:\d+\))|"(?:rawInput|rawOutput|sessionUpdate|toolCallId)"\s*:/imu.test(
        body,
      )
    )
      return false;
    const key = compact(body);
    if (!key || compact(prompt).includes(key)) return false;
    if (this.sources.some((source) => compact(source) === key)) return false;
    if (
      this.sources.some((source) => {
        const words = tokens(source).map(compact).filter(Boolean);
        return words.length >= 3 && key.includes(words.join(""));
      })
    )
      return false;
    for (const lane of [this.raw, this.displayed, this.sequence])
      if (privateInstruction.test(compact(lane.join("") + body))) return false;
    const bodyTokens = tokens(body).map(compact);
    const tokenSet = new Set(bodyTokens);
    const tokenText = bodyTokens.join(" ");
    const codePrefixes = bodyTokens.flatMap(
      (word) => /^(\p{L}{2,})\d+$/u.exec(word)?.[1] ?? [],
    );
    for (const source of this.diagnostics) {
      const normalized = compact(source);
      if (
        normalized.length >= 3 &&
        (key.includes(normalized) || normalized.includes(key))
      )
        return false;
      for (const word of tokens(source)) {
        // Distinctive identifiers can be embedded in a larger token.
        const parts = word
          .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
          .split(/[ _-]/u);
        for (const part of parts) {
          if (part.length < 2) continue;
          const identifier = compact(part);
          if (
            identifier &&
            ((/\p{Lu}/u.test(part) && tokenSet.has(identifier)) ||
              ((part === part.toUpperCase() ||
                /\d/u.test(identifier) ||
                (part.length >= 4 && parts.length > 1)) &&
                tokenText.includes(identifier)))
          )
            return false;
        }
      }
      const words = tokens(source).map(compact).filter(Boolean);
      if (
        words.length === 1 &&
        normalized.length >= 3 &&
        (bodyTokens.some((word) => word.startsWith(normalized.slice(-3))) ||
          codePrefixes.some((prefix) => normalized.endsWith(prefix)))
      )
        return false;
      for (let i = 0; i + 2 < words.length; i++)
        if (key.includes(words.slice(i, i + 3).join(""))) return false;
    }
    return true;
  }
}
