import * as Schema from "effect/Schema";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DesktopError,
  type DesktopCommandInput,
  type DesktopCommandResult,
  type DesktopState,
  type DesktopInventory,
} from "@t3tools/contracts/testDesktop";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as DateTime from "effect/DateTime";
import { EnvironmentAuth, type AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { ServerConfig } from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { DeviceDesktop, connectKey } from "./DeviceDesktop.ts";
import { askHost } from "./DevicePermissions.ts";
import { inspectDisplay, shareDisplay, vncDisplay } from "./DeviceDisplay.ts";
import { DesktopManager } from "./DesktopManager.ts";
import { createDesktopRuntime } from "./runtime/index.ts";

export class TestDesktop extends Context.Service<
  TestDesktop,
  {
    readonly requestDesktop: (
      os: string,
    ) => Effect.Effect<"pending" | "trusted" | "unavailable" | "ambiguous", DesktopError>;
    readonly command: (
      input: DesktopCommandInput,
      session: AuthenticatedSession,
    ) => Effect.Effect<DesktopCommandResult, DesktopError>;
    readonly inventory: Stream.Stream<DesktopInventory, DesktopError>;
    readonly state: (threadId: ThreadId) => Stream.Stream<DesktopState, DesktopError>;
    readonly uploadIso: (
      name: string,
      size: number,
      body: AsyncIterable<Uint8Array>,
    ) => Effect.Effect<string, DesktopError>;
    readonly attach: (
      ...args: [...Parameters<DesktopManager["attach"]>, AuthenticatedSession]
    ) => Effect.Effect<ReturnType<DesktopManager["attach"]>, DesktopError, Scope.Scope>;
  }
>()("wino/testDesktop/TestDesktop") {}

const isDesktopError = Schema.is(DesktopError);

const make = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth;
  const config = yield* ServerConfig;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const root = path.join(config.baseDir, "test-desktops");
  const manager = new DesktopManager(root, createDesktopRuntime(root));

  const device = new DeviceDesktop(
    config.secretsDir,
    {
      inspect: inspectDisplay,
      share: shareDisplay,
      approve: askHost,
      now: Date.now,
    },
    vncDisplay,
  );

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
    Effect.catch((cause) =>
      Effect.logWarning("Desktop workspace lookup failed", { cause }).pipe(
        Effect.andThen(Effect.fail(new DesktopError({ reason: "workspace" }))),
      ),
    ),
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

  const connectDevices = Effect.fn("TestDesktop.connectDevices")(function* () {
    const devices = yield* auth.listConnectDevices().pipe(
      Effect.tapError((cause) => Effect.logWarning("Listing Connect devices failed", { cause })),
      Effect.mapError(() => new DesktopError({ reason: "storage" })),
    );

    return devices.map((d) => {
      const approvedAt = DateTime.toEpochMillis(d.approvedAt);
      const os = d.client?.os?.trim() ?? "";

      return {
        approvedAt,
        thumbprint: d.proofKeyThumbprint,
        key: connectKey(d.proofKeyThumbprint, approvedAt),
        os,
        name:
          [os, d.client?.browser].filter(Boolean).join(" · ").slice(0, 64).trim() || "T3 Connect",
      };
    });
  });

  const requestDesktop: TestDesktop["Service"]["requestDesktop"] = Effect.fn(
    "TestDesktop.requestDesktop",
  )(function* (os) {
    const devices = yield* connectDevices();
    const matches = devices.filter((d) => d.os && d.os.toLowerCase() === os.trim().toLowerCase());

    if (matches.length !== 1) return "ambiguous" as const;
    const target = matches[0]!;

    return yield* Effect.tryPromise({
      try: () => device.request(target.key, target.name, new Set(devices.map((d) => d.key))),
      catch: () => new DesktopError({ reason: "unavailable" }),
    });
  });

  const command = Effect.fn("TestDesktop.command")(function* (
    input: DesktopCommandInput,
    session: AuthenticatedSession,
  ) {
    const { action } = input;

    if (
      action.kind === "deviceStatus" ||
      action.kind === "deviceConnect" ||
      action.kind === "deviceRequest" ||
      action.kind === "deviceApprove" ||
      action.kind === "deviceDeny" ||
      action.kind === "deviceRevoke" ||
      action.kind === "deviceAccess"
    ) {
      // Connect preserves approvedAt across exchanges, but replaces it after revocation.
      let approvedAt: number | undefined;

      const active = new Map<string, string>();

      if (
        session.subject === "cloud-connect" &&
        session.proofKeyThumbprint &&
        session.method === "dpop-access-token"
      ) {
        const devices = yield* connectDevices();
        const client = devices.find((d) => d.thumbprint === session.proofKeyThumbprint);

        if (!client) return yield* new DesktopError({ reason: "unavailable" });
        approvedAt = client.approvedAt;

        for (const d of devices) active.set(d.key, d.name);
      }

      return yield* Effect.tryPromise({
        try: () => device.command(session, action, approvedAt, active),
        catch: (cause) =>
          isDesktopError(cause) ? cause : new DesktopError({ reason: "unavailable" }),
      });
    }

    if (!input.threadId) return yield* new DesktopError({ reason: "workspace" });
    const context = yield* workspace(input.threadId);
    yield* initialize;

    return yield* Effect.tryPromise({
      try: () => manager.command(context, input.action),
      catch: (cause) => (isDesktopError(cause) ? cause : new DesktopError({ reason: "runtime" })),
    });
  });

  const observe = <A>(read: () => A) =>
    Stream.callback<A, DesktopError>(
      (queue) =>
        Effect.gen(function* () {
          yield* initialize;
          const unsubscribe = manager.subscribe(() => Queue.offerUnsafe(queue, read()));

          yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

          return yield* Effect.never;
        }),
      { bufferSize: 1, strategy: "sliding" },
    );

  const inventory = observe(() => manager.inventory()).pipe(
    Stream.changesWith(
      (a, b) =>
        a.length === b.length &&
        a.every(
          (item, i) =>
            item.id === b[i]?.id && item.status === b[i]?.status && item.name === b[i]?.name,
        ),
    ),
  );

  const state = (threadId: ThreadId) =>
    Stream.unwrap(
      Effect.map(workspace(threadId), ({ projectId }) => observe(() => manager.state(projectId))),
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

  const uploadIso: TestDesktop["Service"]["uploadIso"] = (name, size, body) =>
    Effect.tryPromise({
      try: () => manager.uploadIso(name, size, body),
      catch: (cause) => (isDesktopError(cause) ? cause : new DesktopError({ reason: "files" })),
    }).pipe(Effect.withSpan("TestDesktop.uploadIso"));

  return TestDesktop.of({ command, inventory, state, attach, requestDesktop, uploadIso });
});

export const layer = Layer.effect(TestDesktop, make);
