import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Socket from "effect/socket/Socket";
import { describe, expect } from "vite-plus/test";

import { joinSocketFrameParts, splitSocketFrame } from "./socketFrameParts.ts";

describe("socketFrameParts", () => {
  it.effect("joins empty prefixed parts and preserves interleaved binary frames", () =>
    Effect.gen(function* () {
      const incoming =
        yield* Queue.unbounded<readonly [string | Uint8Array, ...Array<string | Uint8Array>]>();

      const baseSocket = Socket.make({
        reader: Effect.succeed({
          upgrade: () => Effect.void,
          pull: Queue.take(incoming),
        }),
        writer: Effect.succeed({
          write: () => Effect.void,
          writeAll: () => Effect.void,
        }),
      });

      const joined = joinSocketFrameParts(baseSocket);
      const reader = yield* joined.reader;
      const binary = new Uint8Array([1, 2, 3]);

      yield* Queue.offer(incoming, ["\u001e", binary, "hello", "plain"]);
      expect(yield* reader.pull).toEqual(['{"_tag":"Pong"}', binary, "hello", "plain"]);

      const split = splitSocketFrame("abcdef", 4);
      yield* Queue.offer(incoming, [split[0]!, ...split.slice(1, -1), binary, split.at(-1)!]);
      const received = yield* reader.pull;
      expect(received.at(-2)).toBe(binary);
      expect(received.at(-1)).toBe("abcdef");
    }),
  );
});
