/** The same normalization as pi-bot, also ignoring Fio's daily timestamps. */
export function memoryKey(line: string) {
  return line
    .replace(/^\s*[-*+]\s+(?:\d{2}:\d{2}\s+)?/, "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

// pi-bot's operational and secret filters. These are heuristics, not a vault.
const OPERATIONAL =
  /\b(?:rate[ -]?limits?|(?:api|access|refresh|bearer|auth) tokens?|tokens? (?:usage|count|budget|remaining|limit)|\d[\d.,]* tokens?|(?:tool|mcp|api) (?:errors?|failures?|timeouts?)|(?:erros?|falhas?) (?:do|da|de) (?:mcp|ferramenta|api)|(?:count|usage|limite|contagem|uso|total|saldo) (?:of |de )?tokens?)\b|\b(?:balance|saldo)\s*(?::|=|is\b|of\b|é\b|de\b|r?\$|\d)/iu;
const SECRET =
  /bearer\s+\S+|\bsk-[\w-]{8,}|\b\d{6,}:[\w-]{20,}|(?:password|senha|api[ _-]?key|secret|credential|credencial|authorization|token)\s*(?:=|:|is\b|é\b)\s*\S+/iu;

export function storable(line: string) {
  const normalized = line.normalize("NFKC");
  return (
    !OPERATIONAL.test(normalized) &&
    !SECRET.test(normalized) &&
    !/[\u0000-\u001f\u007f\u2028\u2029]/.test(line)
  );
}

export function containsEntry(contents: string, line: string) {
  const key = memoryKey(line);
  return contents.split(/\r?\n/).some((item) => memoryKey(item) === key);
}
