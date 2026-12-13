import * as Schema from "effect/Schema";
import {
  DesktopError,
  type DesktopCommandInput,
  type DesktopCommandResult,
  type DesktopState,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { ServerConfig } from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { DeviceDesktop } from "./DeviceDesktop.ts";
import { askHost } from "./DevicePermissions.ts";
import { inspectDisplay, shareDisplay } from "./DeviceDisplay.ts";
import { DesktopManager } from "./DesktopManager.ts";
import { createDesktopRuntime } from "./runtime/index.ts";

export class TestDesktop extends Context.Service<
  TestDesktop,
  {
    readonly command: (
      input: DesktopCommandInput,
      session: AuthenticatedSession,
    ) => Effect.Effect<DesktopCommandResult, DesktopError>;
    readonly state: (threadId: ThreadId) => Stream.Stream<DesktopState, DesktopError>;
    readonly attach: (
      ...args: [...Parameters<DesktopManager["attach"]>, AuthenticatedSession]
    ) => Effect.Effect<ReturnType<DesktopManager["attach"]>, DesktopError, Scope.Scope>;
  }
>()("wino/testDesktop/TestDesktop") {}

const isDesktopError = Schema.is(DesktopError);

const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const root = path.join(config.baseDir, "test-desktops");
  const manager = new DesktopManager(root, createDesktopRuntime(root));

  const device = new DeviceDesktop(config.secretsDir, {
    inspect: inspectDisplay,
    share: shareDisplay,
    approve: askHost,
    now: Date.now,
  });

  yield* Effect.addFinalizer(() =>
    Effect.tryPromise({
      try: () => Promise.all([device.close(), manager.close()]),
      catch: () => new DesktopError({ reason: "runtime" }),
    }).pipe(Effect.ignore({ log: true })),
  );

  const workspace = Effect.fn("TestDesktop.workspace")(
    function* (threadId: ThreadId) {
      const shell = yield* threads.getThreadShell(threadId);

      if (!shell) return yield* new DesktopError({ reason: "workspace" });
      const project = yield* projects.getById(shell.projectId);

      if (Option.isNone(project)) return yield* new DesktopError({ reason: "workspace" });

      return {
        projectId: shell.projectId,
        threadId,
        workspace: shell.worktreePath || project.value.workspaceRoot,
      };
    },
    Effect.mapError(() => new DesktopError({ reason: "workspace" })),
  );

  const initialize = Effect.tryPromise({
    try: () => manager.init(),
    catch: () => new DesktopError({ reason: "storage" }),
  });

  const reap = Effect.tryPromise({
    try: () => manager.expire(),
    catch: () => new DesktopError({ reason: "runtime" }),
  }).pipe(Effect.ignore({ log: true }));

  // A fresh host should never probe Podman until someone opens Desktop.
  yield* fs.exists(path.join(root, "state", "desktops.json")).pipe(
    Effect.flatMap((exists) => (exists ? initialize : Effect.void)),
    Effect.ignore({ log: true }),
    Effect.andThen(Effect.forever(Effect.sleep("1 minute").pipe(Effect.andThen(reap)))),
    Effect.forkScoped,
  );

  const command = Effect.fn("TestDesktop.command")(function* (
    input: DesktopCommandInput,
    session: AuthenticatedSession,
  ) {
    const context = yield* workspace(input.threadId);
    const { action } = input;

    if (
      action.kind === "deviceStatus" ||
      action.kind === "deviceConnect" ||
      action.kind === "deviceAccess"
    ) {
      return yield* Effect.tryPromise({
        try: () => device.command(session, action),
        catch: (cause) =>
          isDesktopError(cause) ? cause : new DesktopError({ reason: "unavailable" }),
      });
    }

    yield* initialize;

    return yield* Effect.tryPromise({
      try: () => manager.command(context, input.action),
      catch: (cause) => (isDesktopError(cause) ? cause : new DesktopError({ reason: "runtime" })),
    });
  });

  const state = (threadId: ThreadId) =>
    Stream.callback<DesktopState, DesktopError>(
      (queue) =>
        Effect.gen(function* () {
          const { projectId } = yield* workspace(threadId);
          yield* initialize;

          const unsubscribe = manager.subscribe(() =>
            Queue.offerUnsafe(queue, manager.state(projectId)),
          );

          yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

          return yield* Effect.never;
        }),
      { bufferSize: 1, strategy: "sliding" },
    );

  const attach: TestDesktop["Service"]["attach"] = Effect.fn("TestDesktop.attach")(
    function* (id, send, watch, session) {
      return yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: async () =>
            id.startsWith("device-")
              ? device.attach(id, session, send)
              : manager.attach(id, send, watch),
          catch: () => new DesktopError({ reason: "unavailable" }),
        }),
        (viewer) => Effect.sync(viewer.leave),
      );
    },
  );

  return TestDesktop.of({ command, state, attach });
});

export const layer = Layer.effect(TestDesktop, make);
