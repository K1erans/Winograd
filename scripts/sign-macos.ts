// oxlint-disable effecttsgo/node-builtin-import -- osx-sign calls `ignore` synchronously.
import * as NodeFS from "node:fs";

import { sign as signApplication, type SignOptions } from "@electron/osx-sign";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

// What codesign prints when Apple's timestamp server drops a request.
const TRANSIENT_CODESIGN_ERROR =
  /A timestamp was expected but was not found|The timestamp service is not available/;

const DATA_DIRECTORIES = [
  "/Contents/Resources/server-compile-cache/",
  "/Contents/Resources/app.asar.unpacked/apps/server/dist/client/assets/",
];

// Thin and universal Mach-O magic numbers in either byte order.
const MACH_O_MAGICS = new Set([
  0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca,
]);

function isMachO(file: string): boolean {
  const descriptor = NodeFS.openSync(file, "r");
  try {
    const magic = Buffer.alloc(4);
    return (
      NodeFS.readSync(descriptor, magic, 0, 4, 0) === 4 && MACH_O_MAGICS.has(magic.readUInt32BE())
    );
  } finally {
    NodeFS.closeSync(descriptor);
  }
}

// osx-sign gives every binary-looking file its own timestamped signature. The app's signature
// already seals its resources, so hundreds of data files only cost about 35s per build.
function isSealedDataFile(file: string): boolean {
  return DATA_DIRECTORIES.some((directory) => file.includes(directory)) && !isMachO(file);
}

class MacSignError extends Schema.TaggedError<MacSignError>()("MacSignError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

// electron-builder retries its own signing but not a custom hook's. Every attempt
// signs with `--force`, so it replaces whatever a failed one left behind.
export default function sign(options: SignOptions): Promise<void> {
  const { ignore } = options;
  return Effect.tryPromise({
    try: () =>
      signApplication({
        ...options,
        batchCodesignCalls: true,
        ignore: (file) =>
          isSealedDataFile(file) ||
          (typeof ignore === "function"
            ? ignore(file)
            : [ignore ?? []].flat().some((pattern) => file.match(pattern) !== null)),
      }),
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
