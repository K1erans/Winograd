import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";

import { ResolvedKeybindingsConfig } from "./keybindings.ts";

const decodeUnknownResolvedKeybindings = Schema.decodeUnknownEffect(ResolvedKeybindingsConfig);

const shortcut = {
  key: "p",
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  modKey: true,
};

it.effect("drops resolved rules with commands this build does not know", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeUnknownResolvedKeybindings([
      { command: "terminal.toggle", shortcut },
      { command: "someFuture.toggle", shortcut },
      { command: "filePicker.toggle", shortcut },
    ]);

    assert.deepEqual(
      parsed.map((rule) => rule.command),
      ["terminal.toggle", "filePicker.toggle"],
    );
  }),
);

it.effect("round-trips resolved Space shortcuts", () =>
  Effect.gen(function* () {
    const codec = Schema.fromJsonString(ResolvedKeybindingsConfig);

    const rules = [
      {
        command: "composer.dictation" as const,
        shortcut: { ...shortcut, key: " ", metaKey: true, modKey: false },
      },
    ];

    const encoded = yield* Schema.encodeEffect(codec)(rules);
    const parsed = yield* Schema.decodeEffect(codec)(encoded);
    assert.deepEqual(parsed, rules);
  }),
);

it.effect("drops malformed resolved rule entries", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeUnknownResolvedKeybindings([
      "garbage",
      { command: "terminal.toggle", shortcut },
      null,
    ]);

    assert.deepEqual(
      parsed.map((rule) => rule.command),
      ["terminal.toggle"],
    );
  }),
);
