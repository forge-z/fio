import { open } from "node:fs/promises";
import { setupInput } from "../setup-input.js";
import { chromiumBinary, render, sizes, type Viewport } from "./chromium.js";
import { destination, loadPage, plainText, reader } from "./page.js";

const help = `Usage:
  fio browser status                            Test offline Chromium rendering
  fio browser read                              Read as terminal text
  fio browser view [desktop|phone] [N]          Display in a Kitty graphics terminal
  fio browser screenshot NEW.png [desktop|phone] [N]

Reconstructed reader snapshots, not original site screenshots. N selects a vertical
slice (default 1, desktop). Enter a public URL at the private terminal prompt.
No credentials, queries, fragments, redirects or page scripts. See docs/browser.md.`;

async function prompt() {
  const io = setupInput();
  try {
    const url = destination(
      await io.read("Public URL (hidden; no secrets): ", true),
    );
    await io.discardPaste();
    const answer = await io.read(
      `GET ${url.href}\nType open to confirm: `,
      false,
      false,
      { choices: ["open"], fresh: true },
    );
    if (answer !== "open") throw Error("Browser cancelled.");
    return url.href;
  } finally {
    try {
      await io.discardPaste();
    } finally {
      io.close();
    }
  }
}

export async function save(file: string, png: Buffer) {
  const output = await open(file, "wx", 0o600);
  try {
    await output.writeFile(png);
    await output.sync();
  } finally {
    await output.close();
  }
}

// Emit only fixed Kitty graphics commands and locally encoded base64 chunks.
// Never interpolate a URL, site text, file name or raw protocol response here.
export function kitty(
  png: Buffer,
  viewport: Viewport,
  columns: number,
  rows: number,
) {
  const { width, height } = sizes[viewport];
  const cols = Math.max(
    1,
    Math.floor(Math.min(columns - 1, ((rows - 4) * 2 * width) / height)),
  );
  const data = png.toString("base64");
  let result = "";
  for (let i = 0; i < data.length; i += 4096) {
    const more = i + 4096 < data.length;
    const options = i === 0 ? `a=T,f=100,q=2,c=${cols},` : "";
    result += `\x1b_G${options}m=${more ? 1 : 0};${data.slice(i, i + 4096)}\x1b\\`;
  }
  return result;
}

export async function browser(args: string[]) {
  if (args.length === 1 && args[0] === "--help") return console.log(help);
  const [action, ...options] = args;
  const file = action === "screenshot" ? options.shift() : undefined;
  const [viewport = "desktop", number = "1"] = options;
  if (
    !["status", "read", "view", "screenshot"].includes(action) ||
    ((action === "status" || action === "read") && options.length) ||
    (action === "screenshot" &&
      (!file || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}\.png$/.test(file))) ||
    options.length > 2 ||
    (viewport !== "desktop" && viewport !== "phone") ||
    !/^[1-9]\d{0,2}$/.test(number)
  )
    throw Error(help);
  const probe = action === "status";
  if (
    !probe &&
    !(process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY)
  )
    throw Error(
      "Use a private interactive terminal. No piped input or output.",
    );
  const binary = action === "read" ? undefined : await chromiumBinary();
  if (!probe && process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0")
    throw Error("Browser requires TLS verification.");
  const page = probe
    ? reader("https://example.invalid", "<h1>Offline test</h1>")
    : await loadPage(await prompt(), AbortSignal.timeout(10000)).catch(() => {
        throw Error(
          "Cannot read this public HTML page. Check the exact URL, network and page limits. Redirects are not followed.",
        );
      });
  if (!binary) return console.log(plainText(page));
  const { png, slices } = await render(
    binary,
    page,
    viewport,
    Number(number),
  ).catch(() => {
    throw Error(
      "Cannot render this slice. Check Chromium, sandbox and namespace support with fio browser status.",
    );
  });
  if (probe) return console.log("Offline Chromium rendering succeeded.");
  if (file) {
    await save(file, png).catch(() => {
      throw Error(
        "Cannot save. Use a new PNG name in a private writable directory; check for partial output.",
      );
    });
  } else {
    console.log(
      kitty(png, viewport, process.stdout.columns, process.stdout.rows),
    );
  }
  console.log(
    `Reconstructed reader snapshot · ${viewport} · slice ${number}/${slices}${page.truncated ? " · truncated" : ""}${file ? ` · ${file}` : ""}`,
  );
}
