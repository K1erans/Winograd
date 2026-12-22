import { sign as signApplication, type SignOptions } from "@electron/osx-sign";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

// What codesign prints when Apple's timestamp server drops a request.
const TRANSIENT_CODESIGN_ERROR =
  /A timestamp was expected but was not found|The timestamp service is not available/;

class MacSignError extends Schema.TaggedError<MacSignError>()("MacSignError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

// electron-builder retries its own signing but not a custom hook's. Every attempt
// signs with `--force`, so it replaces whatever a failed one left behind.
export default function sign(options: SignOptions): Promise<void> {
  return Effect.tryPromise({
    try: () => signApplication({ ...options, batchCodesignCalls: true }),
    catch: (cause) =>
      new MacSignError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
  }).pipe(
    Effect.retry({
      schedule: Schedule.exponential("5 seconds"),
      times: 3,
      while: (error) => TRANSIENT_CODESIGN_ERROR.test(error.message),
    }),
    Effect.runPromise,
  );
}
