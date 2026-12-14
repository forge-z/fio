// Fail-closed handling of ACP `session/request_permission` for Fio's Pi
// adapter. `@openma/pi-acp` 0.1.9 maps every `ctx.ui.select()` option to
// `allow_once`, so a "Deny" choice is offered as an allow option, and a
// cancelled, failed or unanswered request reaches the extension as "no
// choice" rather than as a rejection. This module repairs both on the ACP
// stream, without changing the adapter's code.

const METHOD = "session/request_permission";

/** Option names that decline. Whole leading words only ("None" is not "No"). */
const DECLINE =
  /^\s*(deny|reject|decline|refuse|block|cancel|no|don'?t allow|do not allow)\b/i;

/**
 * Gives declining options a reject kind. Allow kinds on a declining name are
 * the only change; nothing is ever upgraded to an allow kind.
 * @param {readonly any[]} options
 * @returns {any[]}
 */
export function normalizeOptions(options) {
  return options.map((option) => {
    if (!option || typeof option !== "object") return option;
    if (typeof option.name !== "string" || !DECLINE.test(option.name))
      return option;
    if (option.kind === "allow_once") return { ...option, kind: "reject_once" };
    if (option.kind === "allow_always")
      return { ...option, kind: "reject_always" };
    return option;
  });
}

/**
 * The option a missing, cancelled or invalid answer turns into.
 * @param {readonly any[]} options
 * @returns {any}
 */
export function rejectOption(options) {
  return (
    options.find((option) => option?.kind === "reject_once") ??
    options.find((option) => option?.kind === "reject_always")
  );
}

/**
 * Anything but an explicit choice of an offered option becomes the reject
 * option, or `cancelled` when the request offered none.
 * @param {any} message A JSON-RPC response from the client.
 * @param {{ reject?: string, ids: Set<string> }} request
 * @returns {any}
 */
export function guardAnswer(message, request) {
  const outcome = message?.result?.outcome;
  if (
    !("error" in message) &&
    outcome?.outcome === "selected" &&
    typeof outcome.optionId === "string" &&
    request.ids.has(outcome.optionId)
  )
    return message;
  return {
    jsonrpc: "2.0",
    id: message.id,
    result: {
      outcome:
        request.reject !== undefined
          ? { outcome: "selected", optionId: request.reject }
          : { outcome: "cancelled" },
    },
  };
}

const key = (/** @type {unknown} */ id) => JSON.stringify(id);

/**
 * Wraps the agent side of an ACP message stream. Outgoing permission
 * requests get normalized option kinds; their answers go through
 * `guardAnswer`.
 * @template {{ readable: ReadableStream<any>, writable: WritableStream<any> }} S
 * @param {S} stream
 * @returns {S}
 */
export function guardPermissions(stream) {
  /** @type {Map<string, { reject?: string, ids: Set<string> }>} */
  const pending = new Map();
  const outgoing = new TransformStream({
    transform(message, controller) {
      if (
        message &&
        typeof message === "object" &&
        message.method === METHOD &&
        "id" in message
      ) {
        const options = normalizeOptions(
          Array.isArray(message.params?.options) ? message.params.options : [],
        );
        pending.set(key(message.id), {
          reject: rejectOption(options)?.optionId,
          ids: new Set(options.map((option) => option?.optionId)),
        });
        message = { ...message, params: { ...message.params, options } };
      }
      controller.enqueue(message);
    },
  });
  const incoming = new TransformStream({
    transform(message, controller) {
      if (
        message &&
        typeof message === "object" &&
        !("method" in message) &&
        "id" in message
      ) {
        const request = pending.get(key(message.id));
        if (request) {
          pending.delete(key(message.id));
          message = guardAnswer(message, request);
        }
      }
      controller.enqueue(message);
    },
  });
  void outgoing.readable.pipeTo(stream.writable).catch(() => undefined);
  return /** @type {S} */ ({
    ...stream,
    readable: stream.readable.pipeThrough(incoming),
    writable: outgoing.writable,
  });
}
