import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import * as TraceDiagnostics from "./TraceDiagnostics.ts";

function ns(ms: number): string {
  return String(BigInt(ms) * 1_000_000n);
}

function record(input: {
  readonly name: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly startMs: number;
  readonly durationMs: number;
  readonly exit?: { readonly _tag: "Success" | "Failure" | "Interrupted"; readonly cause?: string };
  readonly events?: ReadonlyArray<unknown>;
}) {
  return JSON.stringify({
    type: "effect-span",
    name: input.name,
    traceId: input.traceId,
    spanId: input.spanId,
    sampled: true,
    kind: "internal",
    startTimeUnixNano: ns(input.startMs),
    endTimeUnixNano: ns(input.startMs + input.durationMs),
    durationMs: input.durationMs,
    attributes: {},
    events: input.events ?? [],
    links: [],
    exit: input.exit ?? { _tag: "Success" },
  });
}

const traceFilePath = "/tmp/server.trace.ndjson";
const readAt = DateTime.makeUnsafe("2026-05-05T10:00:00.000Z");

function aggregateLines(lines: ReadonlyArray<string>) {
  const aggregator = TraceDiagnostics.makeTraceDiagnosticsAggregator();
  lines.forEach(aggregator.addLine);
  return aggregator.finish({
    traceFilePath,
    scannedFilePaths: TraceDiagnostics.toRotatedTracePaths(traceFilePath, 1),
    readAt,
  });
}

function readTraces(fileSystem: Partial<FileSystem.FileSystem>) {
  return TraceDiagnostics.readTraceDiagnostics({ traceFilePath, maxFiles: 1, readAt }).pipe(
    Effect.provide(TraceDiagnostics.layer.pipe(Layer.provide(FileSystem.layerNoop(fileSystem)))),
  );
}

describe("TraceDiagnostics", () => {
  it.effect("aggregates failures, slow spans, log levels, and parse errors", () =>
    Effect.sync(() => {
      const diagnostics = aggregateLines([
        record({
          name: "server.getConfig",
          traceId: "trace-a",
          spanId: "span-a",
          startMs: 1_000,
          durationMs: 50,
        }),
        "not-json",
        record({
          name: "orchestration.dispatch",
          traceId: "trace-b",
          spanId: "span-b",
          startMs: 2_000,
          durationMs: 1_500,
          exit: { _tag: "Failure", cause: "Provider crashed" },
          events: [
            {
              name: "provider failed",
              timeUnixNano: ns(3_400),
              attributes: { "effect.logLevel": "Error" },
            },
          ],
        }),
        record({
          name: "orchestration.dispatch",
          traceId: "trace-c",
          spanId: "span-c",
          startMs: 4_000,
          durationMs: 250,
          exit: { _tag: "Failure", cause: "Provider crashed" },
        }),
        record({
          name: "git.status",
          traceId: "trace-d",
          spanId: "span-d",
          startMs: 5_000,
          durationMs: 25,
          exit: { _tag: "Interrupted", cause: "Interrupted" },
          events: [
            {
              name: "status delayed",
              timeUnixNano: ns(5_010),
              attributes: { "effect.logLevel": "Warning" },
            },
          ],
        }),
      ]);

      assert.equal(diagnostics.recordCount, 4);
      assert.equal(DateTime.formatIso(diagnostics.readAt), "2026-05-05T10:00:00.000Z");
      assert.equal(
        Option.match(diagnostics.firstSpanAt, {
          onNone: () => null,
          onSome: DateTime.formatIso,
        }),
        "1970-01-01T00:00:01.000Z",
      );
      assert.equal(
        Option.match(diagnostics.lastSpanAt, {
          onNone: () => null,
          onSome: DateTime.formatIso,
        }),
        "1970-01-01T00:00:05.025Z",
      );
      assert.equal(diagnostics.parseErrorCount, 1);
      assert.equal(diagnostics.failureCount, 2);
      assert.equal(diagnostics.interruptionCount, 1);
      assert.equal(diagnostics.slowSpanCount, 1);
      assert.equal(diagnostics.logLevelCounts.Error, 1);
      assert.equal(diagnostics.logLevelCounts.Warning, 1);
      assert.equal(diagnostics.commonFailures[0]?.name, "orchestration.dispatch");
      assert.equal(diagnostics.commonFailures[0]?.count, 2);
      assert.equal(diagnostics.latestFailures[0]?.traceId, "trace-c");
      assert.equal(diagnostics.slowestSpans[0]?.traceId, "trace-b");
      assert.equal(diagnostics.latestWarningAndErrorLogs[0]?.message, "status delayed");
      assert.equal(diagnostics.topSpansByCount[0]?.name, "orchestration.dispatch");
    }),
  );

  it.effect("streams rotated files into the same result as reading them whole", () =>
    Effect.gen(function* () {
      const files = new Map([
        [
          `${traceFilePath}.1`,
          [
            record({
              name: "server.getConfig",
              traceId: "trace-a",
              spanId: "span-a",
              startMs: 1_000,
              durationMs: 50,
            }),
            "not-json",
            record({
              name: "orchestration.dispatch",
              traceId: "trace-b",
              spanId: "span-b",
              startMs: 2_000,
              durationMs: 1_500,
              exit: { _tag: "Failure", cause: "Provider crashed: café 🔥" },
            }),
            "",
          ].join("\r\n"),
        ],
        [
          traceFilePath,
          [
            record({
              name: "git.status",
              traceId: "trace-c",
              spanId: "span-c",
              startMs: 3_000,
              durationMs: 25,
              exit: { _tag: "Interrupted", cause: "Interrupted" },
              events: [
                {
                  name: "status delayed ⏳",
                  timeUnixNano: ns(3_010),
                  attributes: { "effect.logLevel": "Warning" },
                },
              ],
            }),
            "",
            record({
              name: "orchestration.dispatch",
              traceId: "trace-d",
              spanId: "span-d",
              startMs: 4_000,
              durationMs: 250,
              exit: { _tag: "Failure", cause: "Provider crashed: café 🔥" },
            }),
          ].join("\n"),
        ],
      ]);
      const encoder = new TextEncoder();
      const encodedFiles = new Map(
        [...files.entries()].map(([filePath, content]) => [filePath, encoder.encode(content)]),
      );
      const fileInfo = (filePath: string, bytes: Uint8Array): FileSystem.File.Info => ({
        type: "File",
        mtime: Option.some(DateTime.toDateUtc(readAt)),
        atime: Option.none(),
        birthtime: Option.none(),
        dev: 1n,
        ino: Option.some(filePath.endsWith(".1") ? 101n : 102n),
        mode: 0o644,
        nlink: Option.some(1n),
        uid: Option.none(),
        gid: Option.none(),
        rdev: Option.none(),
        size: ByteSize.bytes(bytes.byteLength),
        blksize: Option.none(),
        blocks: Option.none(),
      });
      const notFound = (method: string, filePath: string) =>
        PlatformError.systemError({
          _tag: "NotFound",
          module: "FileSystem",
          method,
          pathOrDescriptor: filePath,
        });

      const diagnostics = yield* readTraces({
        readDirectory: () => Effect.succeed(["server.trace.ndjson.1", "server.trace.ndjson"]),
        stat: (filePath) => {
          const bytes = encodedFiles.get(filePath);
          return bytes === undefined
            ? Effect.fail(notFound("stat", filePath))
            : Effect.succeed(fileInfo(filePath, bytes));
        },
        open: (filePath) => {
          const bytes = encodedFiles.get(filePath);
          if (bytes === undefined) {
            return Effect.fail(notFound("open", filePath));
          }
          let cursor = 0;
          const file: FileSystem.File = {
            [FileSystem.FileTypeId]: FileSystem.FileTypeId,
            stat: Effect.succeed(fileInfo(filePath, bytes)),
            seek: (offset) =>
              Effect.sync(() => {
                cursor = Number(offset);
                return offset;
              }),
            sync: Effect.void,
            read: () => Effect.succeed(0),
            readAlloc: () =>
              Effect.sync(() => {
                if (cursor >= bytes.byteLength) return Option.none();
                const chunk = Uint8Array.of(bytes[cursor]!);
                cursor += 1;
                return Option.some(chunk);
              }),
            truncate: () => Effect.void,
            write: () => Effect.succeed(0),
            writeAll: () => Effect.void,
          };
          return Effect.succeed(file);
        },
      });

      assert.equal(diagnostics.recordCount, 4);
      assert.deepStrictEqual(
        diagnostics,
        aggregateLines([...files.values()].flatMap((text) => text.split(/\r?\n/))),
      );
    }),
  );

  it.effect("keeps unix-nano edge cases and slow-span ties", () =>
    Effect.sync(() => {
      const span = (spanId: string, start: string, end: string, durationMs = 1) =>
        JSON.stringify({
          name: "a",
          traceId: "t",
          spanId,
          startTimeUnixNano: start,
          endTimeUnixNano: end,
          durationMs,
        });
      const iso = (value: Option.Option<DateTime.Utc>) =>
        Option.match(value, { onNone: () => null, onSome: DateTime.formatIso });
      const diagnostics = aggregateLines([
        span("zero", "0", "1999999"),
        span("signed", "-1500000", "-1500000"),
        span("bad-start", "12a", "5000000"),
        span("max", "8640000000000000999999", "8640000000000000999999"),
        span("too-late", "0", "8640000000000001000000"),
        span("bad-end", "0", "1e9"),
        ...Array.from({ length: 11 }, (_, index) => span(`tie-${index}`, "0", "1000000", 7)),
      ]);

      assert.equal(diagnostics.recordCount, 15);
      assert.equal(diagnostics.parseErrorCount, 2);
      assert.equal(iso(diagnostics.firstSpanAt), "1969-12-31T23:59:59.999Z");
      assert.equal(iso(diagnostics.lastSpanAt), "+275760-09-13T00:00:00.000Z");
      assert.deepStrictEqual(
        diagnostics.slowestSpans.map((item) => item.spanId),
        Array.from({ length: 10 }, (_, index) => `tie-${index}`),
      );
    }),
  );

  it.effect(
    "discovers existing trace files from the directory without probing absent backups",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-trace-diag-" });
        const activePath = path.join(dir, "server.trace.ndjson");
        const backup1Path = `${activePath}.1`;

        yield* realFs.writeFileString(
          backup1Path,
          `${record({
            name: "server.getConfig",
            traceId: "trace-1",
            spanId: "span-1",
            startMs: 1_000,
            durationMs: 25,
          })}\n`,
        );
        yield* realFs.writeFileString(
          activePath,
          `${record({
            name: "git.status",
            traceId: "trace-2",
            spanId: "span-2",
            startMs: 2_000,
            durationMs: 1_200,
          })}\n`,
        );

        const statted: Array<string> = [];
        const opened: Array<string> = [];
        const trackedFs = FileSystem.FileSystem.of({
          ...realFs,
          stat: (target) => {
            statted.push(target);
            return realFs.stat(target);
          },
          open: (target, options) => {
            opened.push(target);
            return realFs.open(target, options);
          },
        });

        const diagnosticsService = yield* TraceDiagnostics.make.pipe(
          Effect.provideService(FileSystem.FileSystem, trackedFs),
        );

        const first = yield* diagnosticsService.read({
          traceFilePath: activePath,
          maxFiles: 9,
          readAt,
        });
        assert.equal(first.recordCount, 2);
        assert.equal(first.slowSpanCount, 1);
        // Absent .2-.9 backups must never be statted or opened.
        assert.deepStrictEqual(statted, [backup1Path, activePath]);
        assert.deepStrictEqual(opened, [backup1Path, activePath]);

        // Second read with no changes must reuse both the rotated archive and active file caches.
        statted.length = 0;
        opened.length = 0;
        const second = yield* diagnosticsService.read({
          traceFilePath: activePath,
          maxFiles: 9,
          readAt,
        });
        assert.deepStrictEqual(second, first);
        assert.deepStrictEqual(statted, [backup1Path, activePath]);
        assert.deepStrictEqual(opened, []);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "incrementally tails active appends, handles partial trailing lines, and invalidates on rotation or truncation",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-trace-diag-tail-" });
        const activePath = path.join(dir, "server.trace.ndjson");
        const backup1Path = `${activePath}.1`;
        const backup2Path = `${activePath}.2`;

        const reads: Array<{
          readonly path: string;
          seekOffset: bigint | undefined;
        }> = [];
        const trackedFs = FileSystem.FileSystem.of({
          ...realFs,
          open: (target, options) =>
            realFs.open(target, options).pipe(
              Effect.map((file) => {
                const entry: { readonly path: string; seekOffset: bigint | undefined } = {
                  path: target,
                  seekOffset: undefined,
                };
                reads.push(entry);
                const wrappedFile: FileSystem.File = {
                  [FileSystem.FileTypeId]: FileSystem.FileTypeId,
                  get stat() {
                    return file.stat;
                  },
                  seek: (offset, from) => {
                    entry.seekOffset = offset;
                    return file.seek(offset, from);
                  },
                  sync: file.sync,
                  read: (buffer, readOptions) => file.read(buffer, readOptions),
                  readAlloc: (size, readOptions) => file.readAlloc(size, readOptions),
                  truncate: (length) => file.truncate(length),
                  write: (buffer) => file.write(buffer),
                  writeAll: (buffer) => file.writeAll(buffer),
                };
                return wrappedFile;
              }),
            ),
        });

        const cachedService = yield* TraceDiagnostics.make.pipe(
          Effect.provideService(FileSystem.FileSystem, trackedFs),
        );
        const readUncached = () =>
          TraceDiagnostics.make.pipe(
            Effect.provideService(FileSystem.FileSystem, realFs),
            Effect.flatMap((fresh) =>
              fresh.read({ traceFilePath: activePath, maxFiles: 3, readAt }),
            ),
          );

        const line1 = record({
          name: "orchestration.dispatch",
          traceId: "t-1",
          spanId: "s-1",
          startMs: 1_000,
          durationMs: 1_500,
          exit: { _tag: "Failure", cause: "boom" },
        });
        const line2 = record({
          name: "git.status",
          traceId: "t-2",
          spanId: "s-2",
          startMs: 2_000,
          durationMs: 80,
          events: [
            {
              name: "slow git",
              timeUnixNano: ns(2_050),
              attributes: { "effect.logLevel": "Warning" },
            },
          ],
        });
        const line3 = record({
          name: "orchestration.dispatch",
          traceId: "t-3",
          spanId: "s-3",
          startMs: 3_000,
          durationMs: 2_200,
          exit: { _tag: "Failure", cause: "boom" },
        });

        // Write line1 + first half of line2 (unterminated partial line mid-write).
        const splitAt = Math.floor(line2.length / 2);
        const line1WithNewline = `${line1}\n`;
        yield* realFs.writeFileString(activePath, `${line1WithNewline}${line2.slice(0, splitAt)}`);

        const read1 = yield* cachedService.read({
          traceFilePath: activePath,
          maxFiles: 3,
          readAt,
        });
        assert.deepStrictEqual(read1, yield* readUncached());
        assert.equal(read1.recordCount, 1);
        assert.equal(read1.parseErrorCount, 1);

        // Complete line2 and append line3 (without trailing newline).
        reads.length = 0;
        const fd = yield* realFs.open(activePath, { flag: "a" });
        yield* fd.writeAll(new TextEncoder().encode(`${line2.slice(splitAt)}\n${line3}`));

        const read2 = yield* cachedService.read({
          traceFilePath: activePath,
          maxFiles: 3,
          readAt,
        });
        assert.deepStrictEqual(read2, yield* readUncached());
        assert.equal(read2.recordCount, 3);
        assert.equal(read2.parseErrorCount, 0);
        assert.equal(read2.commonFailures[0]?.count, 2);
        assert.equal(read2.slowestSpans[0]?.spanId, "s-3");
        // Must have read incrementally starting at the byte offset right after line1's newline.
        assert.deepStrictEqual(reads, [
          { path: activePath, seekOffset: BigInt(Buffer.byteLength(line1WithNewline)) },
        ]);

        // Rotate: active -> .1, create new active with new inode.
        reads.length = 0;
        yield* realFs.rename(activePath, backup1Path);
        const line4 = record({
          name: "server.getConfig",
          traceId: "t-4",
          spanId: "s-4",
          startMs: 4_000,
          durationMs: 12,
        });
        yield* realFs.writeFileString(activePath, `${line4}\n`);

        const read3 = yield* cachedService.read({
          traceFilePath: activePath,
          maxFiles: 3,
          readAt,
        });
        assert.deepStrictEqual(read3, yield* readUncached());
        assert.equal(read3.recordCount, 4);

        // Rotate again: .1 -> .2 (same inode!), active -> .1, create new active.
        // .2 must be served from archive cache without re-opening!
        reads.length = 0;
        yield* realFs.rename(backup1Path, backup2Path);
        yield* realFs.rename(activePath, backup1Path);
        const line5 = record({
          name: "server.getConfig",
          traceId: "t-5",
          spanId: "s-5",
          startMs: 5_000,
          durationMs: 15,
        });
        yield* realFs.writeFileString(activePath, `${line5}\n`);

        const read4 = yield* cachedService.read({
          traceFilePath: activePath,
          maxFiles: 3,
          readAt,
        });
        assert.deepStrictEqual(read4, yield* readUncached());
        assert.equal(read4.recordCount, 5);
        assert.notInclude(
          reads.map((entry) => entry.path),
          backup2Path,
        );

        // Truncate active file in place (same inode, smaller size).
        reads.length = 0;
        const truncatedLine = record({
          name: "trunc",
          traceId: "t-6",
          spanId: "s-6",
          startMs: 6_000,
          durationMs: 5,
        });
        yield* realFs.truncate(activePath, 0);
        yield* realFs.writeFileString(activePath, `${truncatedLine}\n`);

        const read5 = yield* cachedService.read({
          traceFilePath: activePath,
          maxFiles: 3,
          readAt,
        });
        assert.deepStrictEqual(read5, yield* readUncached());
        assert.equal(read5.recordCount, 5);
        assert.deepStrictEqual(reads, [{ path: activePath, seekOffset: undefined }]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("does not poison the archive cache when rotation occurs between stat and open", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-trace-diag-race-" });
      const activePath = path.join(dir, "server.trace.ndjson");
      const backup1Path = `${activePath}.1`;
      const backup2Path = `${activePath}.2`;

      // Original .1 has a failure; replacement .1 (rotated from active) is at least as large and has no failures.
      const originalBackup1 = `${record({
        name: "old.archive.failure",
        traceId: "t-old",
        spanId: "s-old",
        startMs: 1_000,
        durationMs: 2_000,
        exit: { _tag: "Failure", cause: "old-archive-boom" },
      })}\n`;
      const replacementBackup1 = `${[
        record({
          name: "new.archive.ok",
          traceId: "t-new-1",
          spanId: "s-new-1",
          startMs: 2_000,
          durationMs: 10,
        }),
        record({
          name: "new.archive.ok",
          traceId: "t-new-2",
          spanId: "s-new-2",
          startMs: 3_000,
          durationMs: 15,
        }),
      ].join("\n")}\n`;
      const newActive = `${record({
        name: "active.ok",
        traceId: "t-active",
        spanId: "s-active",
        startMs: 4_000,
        durationMs: 5,
      })}\n`;

      yield* realFs.writeFileString(backup1Path, originalBackup1);
      yield* realFs.writeFileString(activePath, replacementBackup1);

      // Rotate .1 -> .2 and active -> .1 right before open(.1) runs (after stat(.1) saw originalBackup1).
      let rotated = false;
      const racingFs = FileSystem.FileSystem.of({
        ...realFs,
        open: (target, options) =>
          Effect.gen(function* () {
            if (!rotated && target === backup1Path) {
              rotated = true;
              yield* realFs.rename(backup1Path, backup2Path);
              yield* realFs.rename(activePath, backup1Path);
              yield* realFs.writeFileString(activePath, newActive);
            }
            return yield* realFs.open(target, options);
          }),
      });

      const cachedService = yield* TraceDiagnostics.make.pipe(
        Effect.provideService(FileSystem.FileSystem, racingFs),
      );
      const readUncached = () =>
        TraceDiagnostics.make.pipe(
          Effect.provideService(FileSystem.FileSystem, realFs),
          Effect.flatMap((fresh) => fresh.read({ traceFilePath: activePath, maxFiles: 3, readAt })),
        );

      // First read experiences the rotation between stat(.1) and open(.1).
      yield* cachedService.read({ traceFilePath: activePath, maxFiles: 3, readAt });
      assert.isTrue(rotated);

      // Second read now sees .2 (originalBackup1), .1 (replacementBackup1), and active (newActive).
      // Because open(.1) fstat'd the opened handle, .2's inode was NOT poisoned by replacementBackup1.
      const second = yield* cachedService.read({ traceFilePath: activePath, maxFiles: 3, readAt });
      assert.deepStrictEqual(second, yield* readUncached());
      assert.equal(second.recordCount, 4);
      assert.equal(second.failureCount, 1);
      assert.equal(second.commonFailures[0]?.name, "old.archive.failure");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
