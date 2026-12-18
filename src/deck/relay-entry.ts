import { createDeckRelay, relayCredentials } from "./relay.js";

try {
  const port = Number(process.env.PORT ?? "8080");
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Invalid PORT.");
  const relay = createDeckRelay(relayCredentials(process.env));
  relay.server.on("error", () => {
    console.error("Deck relay could not listen.");
    process.exitCode = 1;
  });
  relay.server.listen(port, "0.0.0.0", () =>
    console.log(`Deck relay listening on :${port}`),
  );
  process.once("SIGTERM", () => void relay.close());
  process.once("SIGINT", () => void relay.close());
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Deck relay startup failed.",
  );
  process.exitCode = 1;
}
