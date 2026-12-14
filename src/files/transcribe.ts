import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";

// Optional local filter. Raw Telegram voice bytes on stdin, UTF-8 transcript
// on stdout. No shell, bot environment, filenames or user-supplied arguments.
export function localTranscriber(command?: string) {
  if (!command || !isAbsolute(command)) return;
  return (bytes: Buffer) =>
    new Promise<string>((resolve, reject) => {
      const child = execFile(
        command,
        [],
        {
          env: { PATH: "/usr/bin:/bin" },
          cwd: "/",
          timeout: 60_000,
          killSignal: "SIGKILL",
          maxBuffer: 64 * 1024,
          encoding: "utf8",
        },
        (error, stdout) => {
          if (error || !stdout.trim())
            reject(new Error("Transcription unavailable"));
          else resolve(stdout.trim());
        },
      );
      child.stdin?.on("error", () => child.kill());
      child.stdin?.end(bytes);
    });
}
