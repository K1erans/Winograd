import * as Effect from "effect/Effect";
import { Argument, Command } from "effect/cli";
import { runNativeSpeechWorker } from "../speech/native.ts";
import { Predicate } from "effect";

export const speechWorkerCommand = Command.make("__speech-worker", {
  mode: Argument.Literals("mode", ["discover", "model"]),
  moduleUrl: Argument.String("module-url").pipe(Argument.optional),
}).pipe(
  Command.unlisted,
  Command.withHandler(({ mode, moduleUrl }) =>
    Effect.promise(() =>
      runNativeSpeechWorker(
        mode,
        Predicate.isTagged(moduleUrl, "Some") ? moduleUrl.value : undefined,
      ),
    ),
  ),
);
