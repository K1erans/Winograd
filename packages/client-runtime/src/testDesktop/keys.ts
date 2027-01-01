import type { DesktopInput } from "@t3tools/contracts/testDesktop";

/** Presses `code` with sticky `modifiers` held, releasing them in reverse order. */
export function pressDesktopKey(
  input: (event: DesktopInput) => void,
  modifiers: Iterable<string>,
  code: string,
) {
  const held = [...modifiers];

  for (const mod of held) input({ type: "key", code: mod, down: true });
  input({ type: "key", code, down: true });
  input({ type: "key", code, down: false });

  for (const mod of held.reverse()) input({ type: "key", code: mod, down: false });
}
