// Adds Fio's approval gate to every Pi session `@openma/pi-acp` creates.
// The adapter builds each session through `piSdk.createAgentSessionServices`;
// wrapping that one call is enough, and a session whose gate did not load
// fails instead of running MCP tools unasked.

import { fioApprovalGate } from "./gate.js";

export const GATE_NAME = "fio-approval-gate";

/**
 * @param {Record<string, any>} sdk The adapter's mutable `piSdk` object.
 * @param {(pi: any) => void} [gate]
 */
export function installGate(sdk, gate = fioApprovalGate) {
  const original = sdk.createAgentSessionServices;
  if (typeof original !== "function")
    throw new Error("fio-pi-acp: the Pi SDK has no createAgentSessionServices");
  const entry = { name: GATE_NAME, hidden: true, factory: gate };
  sdk.createAgentSessionServices = async (/** @type {any} */ options) => {
    const loader = options?.resourceLoaderOptions ?? {};
    // Last, so the gate sees the input earlier handlers may have changed.
    const services = await original.call(sdk, {
      ...options,
      resourceLoaderOptions: {
        ...loader,
        extensionFactories: [...(loader.extensionFactories ?? []), entry],
      },
    });
    const loaded = services?.resourceLoader?.getExtensions?.();
    const path = `<inline:${GATE_NAME}>`;
    if (
      !loaded?.extensions?.some((/** @type {any} */ e) => e?.path === path) ||
      loaded.errors?.some((/** @type {any} */ e) => e?.path === path)
    )
      throw new Error("fio-pi-acp: the MCP approval gate did not load");
    return services;
  };
}
