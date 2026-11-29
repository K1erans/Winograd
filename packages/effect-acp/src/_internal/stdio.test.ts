import { assert, describe, it } from "@effect/vitest";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";

import * as AcpError from "../errors.ts";
import { createTerminationError } from "./stdio.ts";

const SystemErrorInput = Data.taggedEnum<
  Data.TaggedEnum<{
    Unknown: Omit<ConstructorParameters<typeof PlatformError.SystemError>[0], "_tag">;
  }>
>();

describe("ACP child process termination", () => {
  it.effect("retains the process identifier and exact exit-status cause", () =>
    Effect.gen(function* () {
      const rootCause = new Error("private process diagnostics");

      const cause = PlatformError.systemError(
        SystemErrorInput.Unknown({
          module: "ChildProcess",
          method: "exitCode",
          cause: rootCause,
        }),
      );

      const error = yield* createTerminationError({
        pid: ChildProcessSpawner.ProcessId(42),
        exitCode: Effect.fail(cause),
      });

      assert.instanceOf(error, AcpError.AcpTransportError);
      assert.equal(error.pid, 42);
      assert.strictEqual(error.cause, cause);
      assert.equal(error.message, "ACP transport operation read-process-exit-status failed.");
      assert.notInclude(error.message, rootCause.message);
    }),
  );
});
