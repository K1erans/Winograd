import type { KeyboardEvent } from "react";
import { Match } from "effect";

const SECTION = "[data-settings-section]";

/** Arrow keys move focus between settings sections without opening them. */
export function handleSettingsSectionKeyDown(event: KeyboardEvent<HTMLElement>) {
  if (
    event.defaultPrevented ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    !(event.target instanceof HTMLElement) ||
    !event.target.matches(SECTION)
  )
    return;
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(SECTION));
  const index = items.indexOf(event.target);

  const next = Match.value(event.key).pipe(
    Match.when("ArrowDown", () => Math.min(index + 1, items.length - 1)),
    Match.when("ArrowUp", () => Math.max(index - 1, 0)),
    Match.when("Home", () => 0),
    Match.when("End", () => items.length - 1),
    Match.orElse(() => undefined),
  );

  const target = next === undefined ? undefined : items[next];

  if (!target) return;
  event.preventDefault();
  target.scrollIntoView({ block: "nearest" });
  target.focus({ preventScroll: true });
}
