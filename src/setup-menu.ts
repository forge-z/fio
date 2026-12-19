// Adapted from pi-bot src/setup.ts and scripts/setup-model.mjs.
// Copyright (c) 2026 ForgeZ, MIT License.
export const SECTION_END = "b - Back without saving\ns - Save and back";
export const ROOT_MENU =
  "Fio setup\n1 - Harnesses\n2 - Bots\n3 - Search & extract\n4 - Smart Cron timeouts\n5 - Smart Cron corrections\ns - Save and restart";
export function sectionAction(input: string) {
  switch (input.trim().toLowerCase()) {
    case "b":
    case "back":
      return "back";
    case "s":
    case "save":
      return "save";
  }
}
