import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import {
  type CursorWorkerMessage,
  type CursorWorkerRequest,
  type SerializedRunnerFailure,
  decodeWorkerRequest,
  encodeWorkerFrame,
  serializeRunResult,
  serializeWorkerError,
} from "./CursorAgentSdkWorkerProtocol.ts";
import * as CursorSdk from "./CursorSdk.ts";
import { runCursorTextGenerationInProcess } from "./textGeneration.ts";

const CLOSE_GRACE = Duration.seconds(3);

type WorkerSessionEntry = Data.TaggedEnum<{
  readonly Opening: {
    readonly closeRequested: boolean;
    readonly settled: Deferred.Deferred<void>;
  };
  readonly Open: {
    readonly session: CursorAgentSdk.CursorAgentSdkSession;
    readonly activeSendStarts: number;
  };
}>;

const WorkerSessionEntry = Data.taggedEnum<WorkerSessionEntry>();

type WorkerRunEntry = Data.TaggedEnum<{
  readonly Starting: {
    readonly sessionId: number;
    readonly cancelRequested: boolean;
  };
  readonly Active: {
    readonly sessionId: number;
    readonly run: CursorAgentSdk.CursorAgentSdkRun;
  };
}>;

const WorkerRunEntry = Data.taggedEnum<WorkerRunEntry>();

type MutableCursorOpenInput = {
  -readonly [
    K in keyof CursorAgentSdk.CursorAgentSdkOpenInput
  ]: CursorAgentSdk.CursorAgentSdkOpenInput[K];
};

type MutableCursorSendInput = {
  -readonly [
    K in keyof CursorAgentSdk.CursorAgentSdkSendInput<never>
  ]: CursorAgentSdk.CursorAgentSdkSendInput<never>[K];
};

function toRunnerFailure(method: string, cause: unknown): SerializedRunnerFailure {
  if (CursorAgentSdk.isCursorAgentSdkRunnerError(cause)) {
    return {
      method: cause.method,
      cause: serializeWorkerError(cause.cause),
    };
  }

  return {
    method,
    cause: serializeWorkerError(cause),
  };
}

function exitFailure(
  method: string,
  exit: Exit.Failure<unknown, unknown>,
): SerializedRunnerFailure {
  const squashed = Cause.squash(exit.cause);

  return toRunnerFailure(method, squashed);
}

/** Runs the Cursor SDK worker loop over Effect's `Stdio` service until `close` or stdin EOF. */
const runCursorSdkWorkerWithStdio = Effect.fn("CursorAgentSdkWorker.run")(function* (options?: {
  readonly shutdownSignal?: Deferred.Deferred<void>;
}) {
  const stdio = yield* Stdio.Stdio;
  const cursorSdk = yield* CursorSdk.CursorSdk;
  const workerScope = yield* Effect.scope;
  const shutdownSignal = options?.shutdownSignal ?? (yield* Deferred.make<void>());
  const outgoing = yield* Queue.unbounded<string, Cause.Done>();

  const writerFiber = yield* Stream.fromQueue(outgoing).pipe(
    Stream.run(stdio.stdout()),
    Effect.ignoreCause,
    Effect.forkScoped,
  );

  const writeMessage = (message: CursorWorkerMessage): void => {
    Queue.offerUnsafe(outgoing, encodeWorkerFrame(message));
  };

  type WorkerPhase = "Running" | "ShuttingDown";

  let workerPhase: WorkerPhase = "Running";
  // One worker hosts every Cursor session; each session is keyed by its open request id.
  const sessionEntries = new Map<number, WorkerSessionEntry>();
  // Other sessions keep the worker alive, so an abandoned generation must be interrupted here.
  const textGenerations = new Map<number, Fiber.Fiber<unknown, unknown>>();
  const runEntries = new Map<number, WorkerRunEntry>();
  const backgroundShellStops = new Map<string, () => void>();
  const sessionIdByOptions = new WeakMap<object, number>();

  const getOpenSession = (sessionId: number) => {
    const entry = sessionEntries.get(sessionId);

    return entry !== undefined && WorkerSessionEntry.$is("Open")(entry) ? entry : undefined;
  };

  const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner((input) => {
    const boundSessionId = sessionIdByOptions.get(input.options);

    return (event) =>
      Effect.sync(() => {
        if (event.payload.type !== "run.cancel" || boundSessionId === undefined) {
          return;
        }

        const sessionEntry = getOpenSession(boundSessionId);

        if (sessionEntry !== undefined && sessionEntry.activeSendStarts > 0) {
          writeMessage({
            type: "protocolLog",
            providerSessionId: input.providerSessionId,
            sessionId: boundSessionId,
            event,
          });
        }
      });
  });

  // Untraced: called from closeSession/close/shutdown handlers that already carry spans.
  const closeSession = Effect.fnUntraced(function* (
    sessionId: number,
    closeOptions?: { readonly awaitOpening?: boolean },
  ): Effect.fn.Return<Exit.Exit<void, CursorAgentSdk.CursorAgentSdkRunnerError>> {
    const shellPrefix = `${sessionId}:`;

    for (const key of backgroundShellStops.keys()) {
      if (key.startsWith(shellPrefix)) backgroundShellStops.delete(key);
    }

    for (const [sendId, entry] of runEntries.entries()) {
      if (entry.sessionId !== sessionId) continue;

      if (WorkerRunEntry.$is("Starting")(entry)) {
        runEntries.set(sendId, WorkerRunEntry.Starting({ sessionId, cancelRequested: true }));
      } else {
        runEntries.delete(sendId);
      }
    }

    const current = sessionEntries.get(sessionId);

    if (current === undefined) {
      return Exit.void;
    }

    if (WorkerSessionEntry.$is("Opening")(current)) {
      sessionEntries.set(
        sessionId,
        WorkerSessionEntry.Opening({ closeRequested: true, settled: current.settled }),
      );

      if (closeOptions?.awaitOpening === true) {
        yield* Deferred.await(current.settled).pipe(
          Effect.timeoutOption(CLOSE_GRACE),
          Effect.ignore,
        );
      }

      return Exit.void;
    }

    sessionEntries.delete(sessionId);

    const closeExit = yield* Effect.exit(
      current.session.close.pipe(Effect.timeoutOption(CLOSE_GRACE)),
    );

    return Exit.isFailure(closeExit) ? closeExit : Exit.void;
  });

  // Untraced: shutdown helper invoked from close request or finalizer.
  const closeAllSessions = Effect.fnUntraced(function* () {
    const ids = Array.from(sessionEntries.keys());

    return yield* Effect.forEach(
      ids,
      (sessionId) => closeSession(sessionId, { awaitOpening: true }),
      {
        concurrency: "unbounded",
      },
    );
  });

  // Untraced: dispatches one decoded worker request; inner runner operations carry spans.
  const handleRequest = Effect.fnUntraced(function* (
    req: CursorWorkerRequest,
  ): Effect.fn.Return<void> {
    if (workerPhase === "ShuttingDown" && req.type !== "close") {
      writeMessage({
        type: "response",
        id: req.id,
        ok: false,
        error: toRunnerFailure(req.type, new Error("Cursor SDK worker is shutting down.")),
      });

      return;
    }

    switch (req.type) {
      case "open": {
        const settled = yield* Deferred.make<void>();
        sessionEntries.set(req.id, WorkerSessionEntry.Opening({ closeRequested: false, settled }));
        sessionIdByOptions.set(req.options, req.id);

        const openInput: MutableCursorOpenInput = {
          operation: req.operation,
          options: req.options,
          threadId: req.threadId,
          providerSessionId: req.providerSessionId,
        };

        if (req.agentId !== undefined) openInput.agentId = req.agentId;

        if (req.storeCwd !== undefined) openInput.storeCwd = req.storeCwd;

        const isStillThisOpening = () => {
          const entry = sessionEntries.get(req.id);

          return (
            entry !== undefined &&
            WorkerSessionEntry.$is("Opening")(entry) &&
            entry.settled === settled
          );
        };

        yield* Effect.gen(function* () {
          const exit = yield* Effect.exit(runner.open(openInput));

          if (Exit.isFailure(exit)) {
            if (isStillThisOpening()) {
              sessionEntries.delete(req.id);
            }

            writeMessage({
              type: "response",
              id: req.id,
              ok: false,
              error: exitFailure("open", exit),
            });

            return;
          }

          const current = sessionEntries.get(req.id);

          const closeRequested =
            current === undefined ||
            !WorkerSessionEntry.$is("Opening")(current) ||
            current.settled !== settled ||
            current.closeRequested;

          if (closeRequested || workerPhase === "ShuttingDown") {
            if (isStillThisOpening()) {
              sessionEntries.delete(req.id);
            }

            yield* exit.value.close.pipe(Effect.timeoutOption(CLOSE_GRACE), Effect.ignore);

            const aborted = Object.assign(new Error("Cursor session was closed while opening."), {
              name: "AbortError",
            });

            writeMessage({
              type: "response",
              id: req.id,
              ok: false,
              error: toRunnerFailure("open", aborted),
            });

            return;
          }

          sessionEntries.set(
            req.id,
            WorkerSessionEntry.Open({
              session: exit.value,
              activeSendStarts: 0,
            }),
          );
          writeMessage({
            type: "response",
            id: req.id,
            ok: true,
            result: { agentId: exit.value.agentId },
          });
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (isStillThisOpening()) {
                sessionEntries.delete(req.id);
              }
            }).pipe(Effect.andThen(Deferred.succeed(settled, undefined))),
          ),
        );

        return;
      }

      case "send": {
        const sessionEntry = getOpenSession(req.sessionId);

        if (sessionEntry === undefined) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: toRunnerFailure("run.start", new Error("Cursor SDK session is not open.")),
          });

          return;
        }

        const session = sessionEntry.session;
        runEntries.set(
          req.id,
          WorkerRunEntry.Starting({ sessionId: req.sessionId, cancelRequested: false }),
        );
        sessionEntries.set(
          req.sessionId,
          WorkerSessionEntry.Open({
            session,
            activeSendStarts: sessionEntry.activeSendStarts + 1,
          }),
        );

        const isSessionStillOpen = () => {
          const current = getOpenSession(req.sessionId);

          return current !== undefined && current.session === session;
        };

        const sendInput: MutableCursorSendInput = {
          message: req.message,
          onDelta: (update) =>
            Effect.sync(() => {
              const currentRun = runEntries.get(req.id);

              if (
                isSessionStillOpen() &&
                currentRun !== undefined &&
                !(WorkerRunEntry.$is("Starting")(currentRun) && currentRun.cancelRequested)
              ) {
                writeMessage({ type: "delta", sendId: req.id, update });
              }
            }),
          onStartupPhase: (phase) =>
            Effect.sync(() => {
              const currentRun = runEntries.get(req.id);

              if (currentRun !== undefined && WorkerRunEntry.$is("Starting")(currentRun)) {
                writeMessage({ type: "startupPhase", sendId: req.id, phase });
              }
            }),
        };

        if (req.options !== undefined) sendInput.options = req.options;

        if (req.summarize !== undefined) sendInput.summarize = req.summarize;

        if (req.resume !== undefined) sendInput.resume = req.resume;

        if (req.listenBackgroundShells === true) {
          sendInput.onBackgroundShell = (event: CursorAgentSdk.CursorBackgroundShellEvent) =>
            Effect.sync(() => {
              const key = `${req.sessionId}:${event.id}`;

              if (event.type === "started") {
                backgroundShellStops.set(key, event.stop);
                writeMessage({
                  type: "backgroundShell",
                  sessionId: req.sessionId,
                  event: {
                    type: "started",
                    id: event.id,
                    pid: event.pid,
                    command: event.command,
                  },
                });

                return;
              }

              backgroundShellStops.delete(key);
              writeMessage({
                type: "backgroundShell",
                sessionId: req.sessionId,
                event,
              });
            });
        }

        const exit = yield* Effect.exit(session.send(sendInput)).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              const current = getOpenSession(req.sessionId);

              if (current !== undefined && current.session === session) {
                sessionEntries.set(
                  req.sessionId,
                  WorkerSessionEntry.Open({
                    session,
                    activeSendStarts: Math.max(0, current.activeSendStarts - 1),
                  }),
                );
              }
            }),
          ),
        );

        const currentRun = runEntries.get(req.id);

        if (Exit.isFailure(exit)) {
          if (currentRun !== undefined && WorkerRunEntry.$is("Starting")(currentRun)) {
            runEntries.delete(req.id);
          }

          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: exitFailure(req.resume === true ? "run.resume" : "run.start", exit),
          });

          return;
        }

        const run = exit.value;

        const cancelledWhileStarting =
          currentRun === undefined ||
          (WorkerRunEntry.$is("Starting")(currentRun) && currentRun.cancelRequested);

        // Session closed or cancel arrived while send was starting: stop the run immediately.
        if (!isSessionStillOpen() || cancelledWhileStarting) {
          if (currentRun !== undefined && WorkerRunEntry.$is("Starting")(currentRun)) {
            runEntries.delete(req.id);
          }

          yield* run.cancel.pipe(Effect.timeoutOption(CLOSE_GRACE), Effect.ignore);

          const aborted = Object.assign(new Error("Cursor run was cancelled while starting."), {
            name: "AbortError",
          });

          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: toRunnerFailure(req.resume === true ? "run.resume" : "run.start", aborted),
          });

          return;
        }

        runEntries.set(req.id, WorkerRunEntry.Active({ sessionId: req.sessionId, run }));
        writeMessage({
          type: "response",
          id: req.id,
          ok: true,
          result: { runId: run.runId, agentId: run.agentId },
        });
        yield* Effect.exit(run.wait).pipe(
          Effect.tap((waitExit) =>
            Effect.sync(() => {
              runEntries.delete(req.id);

              if (Exit.isFailure(waitExit)) {
                writeMessage({
                  type: "runDone",
                  sendId: req.id,
                  ok: false,
                  error: exitFailure("run.wait", waitExit),
                });

                return;
              }

              writeMessage({
                type: "runDone",
                sendId: req.id,
                ok: true,
                result: serializeRunResult(waitExit.value),
              });
            }),
          ),
          Effect.asVoid,
          Effect.forkIn(workerScope),
        );

        return;
      }

      case "stopBackgroundShell": {
        const key = `${req.sessionId}:${req.shellId}`;
        const stop = backgroundShellStops.get(key);
        backgroundShellStops.delete(key);
        yield* Effect.try({ try: () => stop?.(), catch: () => undefined }).pipe(Effect.ignore);
        writeMessage({ type: "response", id: req.id, ok: true, result: null });

        return;
      }

      case "steer": {
        const entry = runEntries.get(req.sendId);

        if (
          entry === undefined ||
          !WorkerRunEntry.$is("Active")(entry) ||
          entry.run.steer === undefined
        ) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: true,
            result: "revert_to_followup",
          });

          return;
        }

        const exit = yield* Effect.exit(entry.run.steer(req.text));

        if (Exit.isFailure(exit)) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: exitFailure("run.steer", exit),
          });

          return;
        }

        writeMessage({ type: "response", id: req.id, ok: true, result: exit.value });

        return;
      }

      case "cancel": {
        const entry = runEntries.get(req.sendId);

        if (entry === undefined) {
          writeMessage({ type: "response", id: req.id, ok: true, result: null });

          return;
        }

        if (WorkerRunEntry.$is("Starting")(entry)) {
          runEntries.set(
            req.sendId,
            WorkerRunEntry.Starting({ sessionId: entry.sessionId, cancelRequested: true }),
          );
          writeMessage({ type: "response", id: req.id, ok: true, result: null });

          return;
        }

        const exit = yield* Effect.exit(entry.run.cancel);

        if (Exit.isFailure(exit)) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: exitFailure("run.cancel", exit),
          });

          return;
        }

        writeMessage({ type: "response", id: req.id, ok: true, result: null });

        return;
      }

      case "listMessages": {
        const sessionEntry = getOpenSession(req.sessionId);

        if (sessionEntry === undefined) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: toRunnerFailure(
              "agent.messages.list",
              new Error("Cursor SDK session is not open."),
            ),
          });

          return;
        }

        const exit = yield* Effect.exit(sessionEntry.session.listMessages);

        if (Exit.isFailure(exit)) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: exitFailure("agent.messages.list", exit),
          });

          return;
        }

        writeMessage({ type: "response", id: req.id, ok: true, result: exit.value });

        return;
      }

      case "readContextUsage": {
        const sessionEntry = getOpenSession(req.sessionId);

        if (sessionEntry?.session.readContextUsage === undefined) {
          writeMessage({ type: "response", id: req.id, ok: true, result: null });

          return;
        }

        const exit = yield* Effect.exit(sessionEntry.session.readContextUsage);

        if (Exit.isFailure(exit)) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: exitFailure("agent.checkpoint.load", exit),
          });

          return;
        }

        writeMessage({ type: "response", id: req.id, ok: true, result: exit.value ?? null });

        return;
      }

      case "runCheckpointed": {
        const sessionEntry = getOpenSession(req.sessionId);

        if (sessionEntry?.session.runCheckpointed === undefined) {
          writeMessage({ type: "response", id: req.id, ok: true, result: false });

          return;
        }

        const exit = yield* Effect.exit(sessionEntry.session.runCheckpointed(req.runId));

        if (Exit.isFailure(exit)) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: exitFailure("agent.run.get", exit),
          });

          return;
        }

        writeMessage({ type: "response", id: req.id, ok: true, result: exit.value });

        return;
      }

      case "rewindAfterRun": {
        const sessionEntry = getOpenSession(req.sessionId);

        if (sessionEntry?.session.rewindAfterRun === undefined) {
          writeMessage({ type: "response", id: req.id, ok: true, result: null });

          return;
        }

        const exit = yield* Effect.exit(sessionEntry.session.rewindAfterRun(req.runId));

        if (Exit.isFailure(exit)) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: exitFailure("agent.rewind", exit),
          });

          return;
        }

        writeMessage({ type: "response", id: req.id, ok: true, result: null });

        return;
      }

      case "textGenerate": {
        const fiber = yield* Effect.forkIn(
          runCursorTextGenerationInProcess(req).pipe(
            Effect.provideService(CursorSdk.CursorSdk, cursorSdk),
          ),
          workerScope,
        );

        textGenerations.set(req.id, fiber);

        const exit = yield* Fiber.await(fiber).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              textGenerations.delete(req.id);
            }),
          ),
        );

        if (Exit.isFailure(exit)) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: exitFailure("textGenerate", exit),
          });

          return;
        }

        writeMessage({
          type: "response",
          id: req.id,
          ok: true,
          result: serializeRunResult(exit.value),
        });

        return;
      }

      case "cancelTextGenerate": {
        const fiber = textGenerations.get(req.textGenerateId);

        if (fiber !== undefined) {
          yield* Effect.forkIn(Fiber.interrupt(fiber), workerScope);
        }

        writeMessage({ type: "response", id: req.id, ok: true, result: null });

        return;
      }

      case "closeSession": {
        const exit = yield* closeSession(req.sessionId);
        writeMessage(
          Exit.isFailure(exit)
            ? { type: "response", id: req.id, ok: false, error: exitFailure("agent.close", exit) }
            : { type: "response", id: req.id, ok: true, result: null },
        );

        return;
      }

      case "close": {
        workerPhase = "ShuttingDown";
        const exits = yield* closeAllSessions();
        const exit = exits.find(Exit.isFailure) ?? Exit.void;

        if (Exit.isFailure(exit)) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: exitFailure("agent.close", exit),
          });
        } else {
          writeMessage({ type: "response", id: req.id, ok: true, result: null });
        }

        yield* Deferred.succeed(shutdownSignal, undefined);

        return;
      }
    }
  });

  const dispatchLine = (line: string): Effect.Effect<void> => {
    if (line.trim().length === 0) return Effect.void;
    let parsed: CursorWorkerRequest;

    try {
      parsed = decodeWorkerRequest(line);
    } catch (cause) {
      return Effect.logWarning("Invalid Cursor SDK worker frame.", { cause });
    }

    return handleRequest(parsed).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          writeMessage({
            type: "response",
            id: parsed.id,
            ok: false,
            error: toRunnerFailure(parsed.type, Cause.squash(cause)),
          });
        }),
      ),
      Effect.forkIn(workerScope),
      Effect.asVoid,
    );
  };

  yield* stdio.stdin.pipe(
    Stream.interruptWhen(Deferred.await(shutdownSignal)),
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach(dispatchLine),
    Effect.ignoreCause,
  );

  workerPhase = "ShuttingDown";
  yield* Effect.forEach(Array.from(textGenerations.values()), (fiber) => Fiber.interrupt(fiber), {
    concurrency: "unbounded",
    discard: true,
  });
  yield* closeAllSessions().pipe(Effect.ignore);
  yield* Queue.end(outgoing);
  yield* Fiber.await(writerFiber).pipe(Effect.timeoutOption(CLOSE_GRACE), Effect.ignore);
});

// The worker has already booted, so agent shells can drop Electron's Node flag and the AppImage env.
export function scrubCursorWorkerEnvironment(env: NodeJS.ProcessEnv): void {
  delete env.ELECTRON_RUN_AS_NODE;
  const scrubbed = stripAppImageRuntimeEnv(env);

  for (const key of Object.keys(env)) {
    if (!Object.hasOwn(scrubbed, key)) delete env[key];
  }

  Object.assign(env, scrubbed);
}

export async function runCursorSdkWorker(
  platformLayer: Layer.Layer<FileSystem.FileSystem | Path.Path | Stdio.Stdio>,
): Promise<void> {
  scrubCursorWorkerEnvironment(process.env);

  // Reserve fd 1 exclusively for NDJSON frames; redirect stray SDK logs to stderr.
  const rawStdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
  // SAFETY: Bound stderr.write has an identical Writable.write signature to stdout.write.
  process.stdout.write = stderrWrite as typeof process.stdout.write;
  console.log = console.info = console.debug = console.warn = console.error;

  const rawStdoutSink = Sink.forEach((chunk: string | Uint8Array) =>
    Effect.callback<void>((resume) => {
      try {
        rawStdoutWrite(chunk, () => resume(Effect.void));
      } catch {
        resume(Effect.void);
      }
    }),
  );

  const workerStdioLayer = Layer.effect(
    Stdio.Stdio,
    Effect.map(Stdio.Stdio, (baseStdio) =>
      Stdio.make({
        args: baseStdio.args,
        stdin: baseStdio.stdin,
        stdout: () => rawStdoutSink,
        stderr: baseStdio.stderr,
      }),
    ),
  );

  const program = Effect.scoped(
    Effect.gen(function* () {
      const shutdownSignal = yield* Deferred.make<void>();

      const onSignal = () => {
        Deferred.doneUnsafe(shutdownSignal, Exit.void);
      };

      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.on("SIGTERM", onSignal);
          process.on("SIGINT", onSignal);
        }),
        () =>
          Effect.sync(() => {
            process.off("SIGTERM", onSignal);
            process.off("SIGINT", onSignal);
          }),
      );
      yield* runCursorSdkWorkerWithStdio({ shutdownSignal });
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(CursorSdk.layer, workerStdioLayer).pipe(Layer.provideMerge(platformLayer)),
    ),
  );

  await Effect.runPromise(program);
  // SDK keep-alive handles can outlive session disposal; exit explicitly once stdout has flushed.
  process.exit(0);
}
