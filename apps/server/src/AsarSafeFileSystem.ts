import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- types the unpatched `original-fs` module.
import type * as NodeFS from "node:fs";

const errorTag = (code: string | undefined): PlatformError.SystemErrorTag => {
  switch (code) {
    case "ENOENT":
      return "NotFound";
    case "EACCES":
    case "EPERM":
      return "PermissionDenied";
    case "EEXIST":
      return "AlreadyExists";
    case "EISDIR":
    case "ENOTDIR":
    case "ELOOP":
      return "BadResource";
    case "EBUSY":
      return "Busy";
    case "ENOTEMPTY":
      return "DirectoryNotEmpty";
    default:
      return "Unknown";
  }
};

/**
 * Under Electron, `node:fs` treats `.asar` files as folders and never unlinks them, so a recursive
 * delete of a folder holding one (Electron in a worktree's `node_modules`) fails partway with
 * ENOTEMPTY. Recursive deletes go through `original-fs`, Electron's unpatched fs; plain Node has none.
 */
export const layer = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    // SAFETY: Electron's `original-fs` is node:fs without the asar patch, so it has the same shape as `typeof NodeFS`; outside Electron getBuiltinModule returns undefined, which the next check handles.
    const originalFs = process.getBuiltinModule("original-fs") as typeof NodeFS | undefined;

    if (originalFs === undefined) return fileSystem;

    return FileSystem.make({
      ...fileSystem,
      remove: (path, options) =>
        options?.recursive
          ? Effect.tryPromise({
              try: () =>
                originalFs.promises.rm(path, { recursive: true, force: options.force ?? false }),
              catch: (cause) =>
                PlatformError.systemError({
                  _tag: errorTag(
                    cause instanceof Error && "code" in cause && Predicate.isString(cause.code)
                      ? cause.code
                      : undefined,
                  ),
                  module: "FileSystem",
                  method: "remove",
                  pathOrDescriptor: path,
                  cause,
                }),
            })
          : fileSystem.remove(path, options),
    });
  }),
);
