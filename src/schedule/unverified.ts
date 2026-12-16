import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";
import { safeMemoryText } from "../memory/extract.js";

// This is not retry evidence. A later completion permits only a private,
// explicitly requested view. Accept a narrow subset of Claude v1 events.
type Tool = Extract<
  SessionUpdate,
  { sessionUpdate: "tool_call" | "tool_call_update" }
>;
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function normalized(value: string) {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}
function words(text: string) {
  return (
    text
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}
export class ReportGuard {
  private blocked = false;
  private words = new Set<string>();
  private chunks = "";
  private progress: string[] = [];
  private raw: string[] = [];

  private sequence: string[] = [];
  private total = 0;
  private message?: string;
  private boundary() {
    if (this.chunks) {
      this.progress.push(this.chunks);
      this.sequence.push(this.chunks);
      if (!this.exclude(this.chunks)) this.blocked = true;
    }
    this.chunks = "";
    this.message = undefined;
  }
  private last?: { id: string; name: string; blocks: unknown[] };
  private open?: { id: string; name: string };
  private failed = false;
  private later = false;
  private diagnostics = "";
  private fragments = new Set<string>();
  private ids = new Set<string>();

  accept(update: SessionUpdate) {
    if (this.blocked) return;
    if (update.sessionUpdate === "agent_message_chunk") {
      if (update._meta != null || update.content.type !== "text")
        this.blocked = true;
      else {
        if (this.message !== update.messageId) this.boundary();
        this.message = update.messageId ?? undefined;
        this.chunks += update.content.text;
        this.total += update.content.text.length;
        if (this.total > 8192) this.blocked = true;
      }
      return;
    }
    if (
      update.sessionUpdate !== "tool_call" &&
      update.sessionUpdate !== "tool_call_update"
    )
      return;
    this.boundary();
    try {
      if (!this.tool(update)) this.blocked = true;
    } catch {
      this.blocked = true;
    }
  }
  // Compare complete tokens as well as normalized windows. Chunk boundaries
  // can split both progress and quoted errors, and short IDs matter too.
  private exclude(text: string, diagnostic = true) {
    if (
      text.length > 8192 ||
      !safeMemoryText(text) ||
      !safeMemoryText(text.normalize("NFKC"))
    )
      return false;
    const key = normalized(text);
    if (diagnostic) {
      // A count can be restated in words or translated. Reject ambiguous
      // sources instead of trusting a literal comparison across languages.
      if (
        /\p{N}|\b(?:no|zero|one|two|three|four|five|six|seven|eight|nine|ten|several|many|um|uma|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez|varios|varias)\b/iu.test(
          text.normalize("NFKD").replace(/\p{M}/gu, ""),
        )
      )
        return false;
      this.diagnostics += key + " ";
      for (const part of words(text.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")))
        this.words.add(part);
      if (this.diagnostics.length > 16384) return false;
    }
    // Also retain short diagnostic identifiers inside mixed-case tokens.
    for (const id of text.match(/[A-Z0-9]{2,}/g) ?? [])
      this.words.add(normalized(id));
    for (const word of words(text)) this.words.add(word);
    for (let i = 0; i + 5 <= key.length; i++)
      this.fragments.add(key.slice(i, i + 5));
    return this.fragments.size + this.words.size <= 8192;
  }
  private tool(event: Tool) {
    // Check independent display blocks too. They can contain diagnostics
    // absent from rawOutput. Unsupported media or sensitive inputs opt out.
    if (event.rawInput !== undefined) {
      const input = JSON.stringify(event.rawInput);
      if (!this.exclude(input, false)) return false;
    }
    if (event.title && !this.exclude(event.title, false)) return false;
    if (event.content && event.content.length > 1) return false;
    for (const block of event.content ?? []) {
      if (
        block.type !== "content" ||
        block.content.type !== "text" ||
        !this.exclude(block.content.text)
      )
        return false;
      // Only accept the exact v1 rendering of the same single raw block.
      // No second stream of display-only text can bypass the privacy gate.
      if (!Array.isArray(event.rawOutput)) return false;
      const raw = object(event.rawOutput[0]).text;
      if (
        typeof raw !== "string" ||
        (block.content.text !== raw &&
          block.content.text !== "```\n" + raw + "\n```")
      )
        return false;
    }
    const id = event.toolCallId;
    const meta = object(event._meta?.claudeCode);
    const name = meta.toolName;
    // A late v1 PostToolUse notification may repeat an already accepted
    // result. Never treat a hook itself as evidence of completion.
    if (meta.toolResponse !== undefined) {
      const response = object(meta.toolResponse);
      return (
        event.sessionUpdate === "tool_call_update" &&
        event.status == null &&
        event.rawOutput === undefined &&
        event.content == null &&
        !this.open &&
        this.last?.id === id &&
        this.last.name === name &&
        Object.keys(event._meta ?? {}).length === 1 &&
        Object.keys(meta).length === 2 &&
        Object.keys(response).length === 1 &&
        JSON.stringify(response.content) === JSON.stringify(this.last.blocks)
      );
    }
    // No subagents, non-execution reasons, hooks with unknown outcomes,
    // concurrent calls, duplicate IDs, or ambiguous tool lifecycles.
    if (
      typeof name !== "string" ||
      Object.keys(meta).length !== 1 ||
      Object.keys(event._meta ?? {}).length !== 1
    )
      return false;
    if (event.sessionUpdate === "tool_call") {
      if (
        this.open ||
        !id.trim() ||
        this.ids.has(id) ||
        event.status !== "pending" ||
        event.rawOutput !== undefined ||
        name !== event.name ||
        !(
          (name === "Read" && event.kind === "read") ||
          ((name === "mcp__executor__call" ||
            name === "mcp__executor__execute") &&
            event.kind === "other")
        )
      )
        return false;
      this.ids.add(id);
      this.open = { id, name };
      return true;
    }
    if (
      !this.open ||
      this.open.id !== id ||
      this.open.name !== name ||
      event.name != null ||
      event.kind != null
    )
      return false;
    if (event.status == null)
      return event.rawOutput === undefined && event.rawInput !== undefined;
    if (event.status !== "completed" && event.status !== "failed") return false;

    this.open = undefined;
    const blocks = event.rawOutput;
    if (!Array.isArray(blocks) || blocks.length !== 1) return false;
    for (const block of blocks) {
      const { type, text } = object(block);
      if (
        type !== "text" ||
        typeof text !== "string" ||
        !text.trim() ||
        Object.keys(block).length !== 2
      )
        return false;
      if (text.length > 4096 || !normalized(text) || !this.exclude(text))
        return false;
      // Arbitrary diagnostics could be translated or paraphrased in the
      // report. Only generic failures with no payload can qualify. This
      // never changes the outcome or identifies an operation as recovered.
      if (
        event.status === "failed" &&
        !/^(?:Timeout|Request timed out|Connection timed out|Connection refused|Network error|Service unavailable|Internal server error|Tool execution failed|File not found|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOENT)\.?$/i.test(
          text,
        )
      )
        return false;
      // A completed wrapper may still carry an internal error. Allow only
      // payload-free acknowledgements; never treat these as proof of success.
      if (
        event.status === "completed" &&
        !/^(?:OK|Done|Completed|Success|Accepted|Concluído|Concluída)\.?$/iu.test(
          text,
        )
      )
        return false;
      this.raw.push(text);
      this.sequence.push(text);
    }
    if (event.status === "failed") {
      this.failed = true;
      this.later = false;
    } else {
      this.last = { id, name, blocks };
      if (this.failed) this.later = true;
    }
    return true;
  }
  report(task: string, final: string, prompt: string) {
    if (
      this.blocked ||
      this.open ||
      !this.later ||
      !final ||
      final.length > 2000 ||
      final.split("\n").length > 40 ||
      !safeMemoryText(task) ||
      !safeMemoryText(final)
    )
      return;
    // Mixed word and chunk boundaries can hide privacy instructions.
    // Any possible opt-out prefix is sufficient to withhold a report.
    for (const lane of [this.progress, this.raw, this.sequence]) {
      const compact = (lane.join("") + final)
        .normalize("NFKD")
        .toLowerCase()
        .replace(/[^a-z]/g, "");
      if (
        /donot|dont|never|forget|offtherecord|keep(?:this|that|it)private|nomemory|nao|nunca|sem|soentrenos|esqueca|secret|apikey|token|password|passcode|privatekey|credential|authorization|senha|segredo|chaveprivada/.test(
          compact,
        )
      )
        return;
    }
    if (
      this.progress.some(
        (part) =>
          !/^(?:Checking|Looking up|Searching|Reading|Working|Consultando|Buscando|Verificando|Lendo)[. …]*$/iu.test(
            part.trim(),
          ),
      )
    )
      return;
    for (const separator of ["", " "]) {
      // The adapter may split an opt-out across progress, display or raw
      // notifications. Inspect each representation and their actual order.
      for (const lane of [this.raw, this.sequence]) {
        const joined = lane.join(separator);
        if (
          joined.length > 16384 ||
          !safeMemoryText((joined + separator + final).normalize("NFKC")) ||
          !safeMemoryText(joined.normalize("NFKC"))
        )
          return;
      }
      const previous = this.progress.join(separator);
      if (
        !this.exclude(previous) ||
        !safeMemoryText((previous + separator + final).normalize("NFKC"))
      )
        return;
    }
    const flat = final.normalize("NFKC");
    // ACP has no trusted final-vs-narration flag. Only admit complete
    // count summaries with a closed vocabulary, not arbitrary prose or
    // arbitrary identifiers. Never extract matching lines from a longer reply.
    if (flat !== final || !flat.split("\n").every(isCountSummary)) return;
    const key = normalized(flat);
    if (
      key.length < 12 ||
      this.chunks.trim() !== final ||
      normalized(prompt).includes(key) ||
      key.includes(normalized(task))
    )
      return;
    // Check in both directions, including short fragments inside identifiers.
    if (words(flat).some((word) => this.diagnostics.includes(word))) return;
    for (const word of this.words) if (key.includes(word)) return;
    for (let i = 0; i + 4 <= key.length; i++)
      if (this.diagnostics.includes(key.slice(i, i + 4))) return;
    for (let i = 0; i + 5 <= key.length; i++)
      if (this.fragments.has(key.slice(i, i + 5))) return;
    return final;
  }
}

function isCountSummary(line: string) {
  return (
    /^(?:The (?:updated |latest )?(?:edition|report|feed|summary|digest|list|search|inbox|calendar) (?:contains|shows|includes|has)|There are|I found|We found) (?:no|one|two|three|four|five|six|seven|eight|nine|ten|several|many) (?:new |updated |unread |upcoming )?(?:articles?|items?|posts?|messages?|events?|entries|changes?|updates?|matches|results?|meetings?|tasks?|reports?|alerts?|offers?|headlines?|stories|releases?)\.$/u.test(
      line,
    ) ||
    /^(?:(?:A edição|A busca|A lista|A agenda|O resumo|O relatório) (?:tem|contém|mostra|inclui)|Há|Encontrei|Foram encontrados|Foram encontradas) (?:zero|um|uma|dois|duas|três|quatro|cinco|seis|sete|oito|nove|dez|vários|várias) (?:novos? |novas? )?(?:artigos?|itens|notícias?|mensagens|eventos?|publicações|alterações|atualizações|resultados?|reuniões|tarefas?|relatórios?|alertas?|ofertas?|manchetes?)(?: novos?| novas?)?\.$/u.test(
      line,
    )
  );
}
