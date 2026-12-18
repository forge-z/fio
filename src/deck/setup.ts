import type { Input } from "../wizard.js";
import { relayUrl, SECRET, SERVER_ID, validId } from "./protocol.js";
import {
  DeckState,
  readDeckSettings,
  reportDeck,
  saveDeckSettings,
} from "./state.js";

export async function setupDeck(dir: string, io: Input) {
  for (;;) {
    const status = reportDeck(dir);
    console.log(
      `\nDeck: ${status.status}${status.lastError ? ` (${status.lastError})` : ""}\n1 - Enable/disable\n2 - Configure relay URL / credential\n3 - Pair Mac\n4 - Devices (list/revoke)\nb - Back`,
    );
    const choice = (await io.ask("Deck choice")).trim().toLowerCase();
    if (choice === "b" || choice === "back") return;
    try {
      const current = readDeckSettings(dir);
      if (choice === "2") {
        const entered = (
          await io.ask(
            current ? "Relay WSS URL (Enter keeps current)" : "Relay WSS URL",
          )
        ).trim();
        const url = entered ? relayUrl(entered) : current?.url;
        if (!url) throw new Error("Enter the WSS URL of your Deck relay.");
        const enteredId = (
          await io.ask("Relay server ID", current?.serverId ?? "fio")
        ).trim();
        const serverId = enteredId || current?.serverId || "fio";
        if (!SERVER_ID.test(serverId))
          throw new Error(
            "Use 1–48 letters, digits, underscores or hyphens for the server ID.",
          );
        const enteredKey = (
          await io.read(
            current
              ? "Relay credential (hidden, Enter keeps current): "
              : "Relay credential (hidden): ",
            true,
          )
        ).trim();
        const credential = enteredKey || current?.credential;
        if (!credential || !SECRET.test(credential))
          throw new Error(
            "Enter the relay credential (32–128 letters, digits, underscores or hyphens).",
          );
        saveDeckSettings(dir, {
          url,
          serverId,
          credential,
          enabled: current?.enabled ?? false,
        });
        console.log(
          "Deck relay settings saved. Changes apply without restarting fio.",
        );
      } else if (choice === "1") {
        if (!current) throw new Error("Configure the relay first.");
        saveDeckSettings(dir, { ...current, enabled: !current.enabled });
        console.log(
          `Deck ${current.enabled ? "disabled" : "enabled"}. Changes apply without restarting fio.`,
        );
      } else if (choice === "3" || choice === "4") {
        if (choice === "3" && !current?.enabled)
          throw new Error("Configure and enable Deck before pairing.");
        const store = new DeckState(dir);
        try {
          if (choice === "3" && current) {
            console.log(
              `Pair Mac: ${store.issueCode(current.serverId)}\nEnter this code in Deck within 5 minutes. It works once. Keep it private.`,
            );
          } else {
            const devices = store.devices();
            if (!devices.length) {
              console.log("No paired devices.");
              continue;
            }
            for (const { id, label, createdAt } of devices)
              console.log(
                `${id}  ${label}  ${new Date(createdAt).toISOString()}`,
              );
            const id = (
              await io.ask("Device ID to revoke (Enter goes back)")
            ).trim();
            if (id)
              console.log(
                validId(id) && store.revoke(id)
                  ? "Device revoked."
                  : "Paired device not found.",
              );
          }
        } finally {
          store.close();
        }
      } else if (choice) console.log("Invalid choice.");
    } catch (error) {
      io.signal?.throwIfAborted();
      console.log(
        error instanceof Error ? error.message : "Deck settings unavailable.",
      );
    }
  }
}
