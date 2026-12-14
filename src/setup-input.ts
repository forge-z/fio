import { once } from "node:events";
import { createInterface } from "node:readline";
import { Transform, Writable } from "node:stream";
import { setImmediate } from "node:timers/promises";

// Hand the terminal to a synchronous interactive child, then resume readline.
export function withSetupTerminal(run: () => void, menu = false) {
  const { stdin } = process;
  if (!stdin.isRaw) return run();
  // The cooked terminal sends SIGINT to both setup and its foreground child.
  const ignoreInterrupt = () => {};
  stdin.pause();
  if (menu) process.on("SIGINT", ignoreInterrupt);
  try {
    stdin.setRawMode(false);
    run();
  } finally {
    try {
      stdin.setRawMode(true);
      stdin.resume();
    } finally {
      if (menu) process.off("SIGINT", ignoreInterrupt);
    }
  }
}

// One reader for the entire visit, including answers pasted across menus.
export function setupInput() {
  const { stdin, stdout } = process;
  const terminal = !!(stdin.isTTY && stdout.isTTY);
  const wasRaw = stdin.isRaw;
  let hidden = true;
  let cancelPrompt = false;
  let discard = 0;
  let buffered = 0;
  // Readline keeps deleted text independently of history. Block Ctrl+Y before
  // it can recall a key into another field, even when both lines were pasted.
  const input = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      // The tail of a cancelled paste must never become a menu command.
      const interrupt = cancelPrompt ? chunk.indexOf(0x03) : -1;
      if (interrupt !== -1) chunk = chunk.subarray(0, interrupt + 1);
      done(
        null,
        chunk.includes(0x19) ? chunk.filter((byte) => byte !== 0x19) : chunk,
      );
    },
  });
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!hidden) stdout.write(chunk);
      done();
    },
  });
  const rl = createInterface({
    input: terminal ? input : stdin,
    output: terminal ? output : undefined,
    terminal,
    historySize: 0,
  });
  rl.on("line", () => {
    // Mute the rest of the paste before readline can echo the next line.
    hidden = true;
    buffered++;
  });
  const controller = new AbortController();
  rl.on("SIGINT", () => {
    if (cancelPrompt) {
      // Finish the line to clear undo/redo without copying it to the kill
      // ring. Discard through this line even if the method was pasted too.
      rl.write("\n");
      discard = buffered;
      return;
    }
    controller.abort(new Error("Setup cancelled."));
    rl.close();
  });
  const lines = rl[Symbol.asyncIterator]();
  let pasting = false;
  let pasteCount = 0;
  if (terminal) {
    input.on("keypress", (_, key) => {
      if (key.name === "paste-start") {
        pasting = true;
        pasteCount++;
      }
      if (key.name === "paste-end" || (key.ctrl && key.name === "c"))
        pasting = false;
    });
    stdin.setRawMode(true);
    stdin.pipe(input);
  }
  async function discardPaste() {
    if (!terminal || controller.signal.aborted) return;
    hidden = true;
    do {
      // Finish even a partial edit to clear undo/redo, then drain readline.
      rl.write("\r");
      while (buffered > 0) {
        await lines.next();
        buffered--;
      }
      // A bracketed paste can pause between lines for more than a poll cycle.
      if (pasting) await once(input, "keypress", { signal: controller.signal });
      // A single paste can span multiple TTY reads. Keep echo off through
      // a full poll cycle before handing the terminal back to the menu.
      await setImmediate();
      await setImmediate();
    } while (pasting || buffered || rl.line);
  }
  async function read(
    prompt: string,
    secret = false,
    localCancel = false,
    display?: {
      choices?: string[];
      publicUrl?: (text: string) => string | undefined;
      fresh?: boolean;
    },
  ) {
    controller.signal.throwIfAborted();
    if (secret && (!terminal || !stdin.isRaw))
      throw new Error("A private terminal is required for hidden input.");
    const queued = buffered > 0 || !!rl.line?.length || pasting;
    const mute = secret || queued || !!display;
    // A key may be pasted into a confirmation by mistake. Render only a
    // recognized answer prefix or a validated public URL, never the raw edit.
    let shown = "";
    const initialPastes = pasteCount;
    function preview(value: string) {
      if (!display || secret || queued) return;
      const text = display.choices?.some((choice) =>
        choice.startsWith(value.toLowerCase()),
      )
        ? value
        : (display.publicUrl?.(value) ?? "");
      if (text === shown) return;
      stdout.write(
        text.startsWith(shown)
          ? text.slice(shown.length)
          : "\r\x1b[2K" + prompt + text,
      );
      shown = text;
    }
    function updated() {
      if (!buffered) preview(rl.line);
    }
    hidden = mute;
    if (terminal) rl.setPrompt(prompt);
    stdout.write(prompt);
    cancelPrompt = localCancel;
    if (terminal && display) stdin.on("data", updated);
    const line = await lines.next().finally(() => stdin.off("data", updated));
    cancelPrompt = false;
    if (line.done)
      throw new Error(
        stdin.isTTY ? "Setup cancelled." : "Setup cancelled before completion.",
      );
    buffered--;
    if (terminal && display) preview(line.value);
    if (terminal && mute) stdout.write("\n");
    if (discard) {
      while (--discard > 0) {
        await lines.next();
        buffered--;
      }
      return "";
    }
    if (
      terminal &&
      display?.fresh &&
      (queued || pasteCount !== initialPastes || buffered || rl.line || pasting)
    )
      return "";
    return line.value.trim();
  }
  async function ask(label: string, fallback?: string, localCancel = false) {
    const prompt = label + (fallback === undefined ? "" : ` [${fallback}]`);
    return (await read(prompt + ": ", false, localCancel)) || fallback || "";
  }
  function close() {
    rl.close();
    if (terminal) {
      stdin.unpipe(input);
      stdin.setRawMode(wasRaw);
    }
  }
  return { ask, read, discardPaste, close, signal: controller.signal };
}
