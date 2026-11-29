import type { DesktopUpdateState } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopState from "./DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";

import { createInitialDesktopUpdateState } from "../updates/updateMachine.ts";
import {
  listen,
  resolveStartupRecoveryOffer,
  StartupRecoveryOffer,
} from "./DesktopStartupRecovery.ts";

const updateState = (patch: Partial<DesktopUpdateState>): DesktopUpdateState => ({
  ...createInitialDesktopUpdateState(
    "0.1.3",
    { hostArch: "arm64", appArch: "arm64", runningUnderArm64Translation: false },
    "latest",
  ),
  enabled: true,
  ...patch,
});

describe("resolveStartupRecoveryOffer", () => {
  it("offers a newer version before going back", () => {
    expect(
      resolveStartupRecoveryOffer(
        updateState({ status: "available", availableVersion: "0.1.4" }),
        "0.1.2",
      ),
    ).toEqual(StartupRecoveryOffer.Update({ version: "0.1.4" }));
  });

  it("offers a retained download after a later check fails", () => {
    expect(
      resolveStartupRecoveryOffer(
        updateState({ status: "error", errorContext: "check", downloadedVersion: "0.1.4" }),
        null,
      ),
    ).toEqual(StartupRecoveryOffer.Update({ version: "0.1.4" }));
  });

  it("waits for the update check before offering to go back", () => {
    expect(resolveStartupRecoveryOffer(updateState({ status: "checking" }), "0.1.2")).toEqual(
      StartupRecoveryOffer.Checking(),
    );
  });

  it("offers the last version that started when no update exists", () => {
    expect(resolveStartupRecoveryOffer(updateState({ status: "up-to-date" }), "0.1.2")).toEqual(
      StartupRecoveryOffer.Reinstall({ version: "0.1.2" }),
    );
  });

  it("does not offer an update that already failed to apply here", () => {
    expect(
      resolveStartupRecoveryOffer(
        updateState({
          status: "downloaded",
          downloadedVersion: "0.1.4",
          notAppliedVersion: "0.1.4",
        }),
        "0.1.2",
      ),
    ).toEqual(StartupRecoveryOffer.Reinstall({ version: "0.1.2" }));
  });

  it("blames the managed policy unless a newer version can read it", () => {
    expect(
      resolveStartupRecoveryOffer(
        updateState({ status: "available", availableVersion: "0.1.4" }),
        "0.1.2",
        true,
      ),
    ).toEqual(StartupRecoveryOffer.Update({ version: "0.1.4" }));
    expect(
      resolveStartupRecoveryOffer(updateState({ status: "up-to-date" }), "0.1.2", true),
    ).toEqual(StartupRecoveryOffer.ManagedPolicy());
  });

  it("falls back to the releases page when this version never started", () => {
    expect(resolveStartupRecoveryOffer(updateState({ status: "disabled" }), "0.1.3")).toEqual(
      StartupRecoveryOffer.Releases(),
    );
    expect(resolveStartupRecoveryOffer(updateState({ status: "up-to-date" }), null)).toEqual(
      StartupRecoveryOffer.Releases(),
    );
  });
});

type AppListener = (...args: readonly unknown[]) => void;

function fakeWindow(stub: Partial<Electron.BrowserWindow>): Electron.BrowserWindow {
  // SAFETY: listen only calls the BrowserWindow members each test stubs.
  return stub as Electron.BrowserWindow;
}

function fakeWebContents(stub: Partial<Electron.WebContents>): Electron.WebContents {
  // SAFETY: listen only calls setWindowOpenHandler and on for the recovery window's webContents.
  return stub as Electron.WebContents;
}

const recoveryLayer = (input: {
  readonly fileSystem: Layer.Layer<FileSystem.FileSystem>;
  readonly appListeners?: Map<string, AppListener>;
  readonly window: Partial<ElectronWindow.ElectronWindow["Service"]>;
  readonly updates: Partial<DesktopUpdates.DesktopUpdates["Service"]>;
}) => {
  const app: Partial<ElectronApp.ElectronApp["Service"]> = {
    on: (event, listener) =>
      Effect.sync(() => {
        // SAFETY: Electron app listeners are invoked with whatever arguments the event emits.
        input.appListeners?.set(event, listener as AppListener);
      }),
  };

  return Layer.mergeAll(
    input.fileSystem,
    Layer.effect(
      DesktopEnvironment.DesktopEnvironment,
      Effect.gen(function* () {
        const path = yield* Path.Path;

        const environment: Partial<DesktopEnvironment.DesktopEnvironment["Service"]> = {
          appVersion: "0.1.3",
          stateDir: "/task/state",
          logDir: "/task/logs",
          path,
        };

        // SAFETY: listen only reads appVersion, stateDir, logDir, and path.
        return environment as DesktopEnvironment.DesktopEnvironment["Service"];
      }),
    ).pipe(Layer.provide(Path.layer)),
    // SAFETY: listen only registers app event listeners.
    Layer.succeed(ElectronApp.ElectronApp, app as ElectronApp.ElectronApp["Service"]),
    // SAFETY: the recovery actions these tests trigger never open external links.
    Layer.succeed(ElectronShell.ElectronShell, {} as ElectronShell.ElectronShell["Service"]),
    // SAFETY: listen only reads shouldUseDarkColors from the theme.
    Layer.succeed(ElectronTheme.ElectronTheme, {
      shouldUseDarkColors: Effect.succeed(false),
    } as ElectronTheme.ElectronTheme["Service"]),
    // SAFETY: listen only reads main and creates the recovery window.
    Layer.succeed(
      ElectronWindow.ElectronWindow,
      input.window as ElectronWindow.ElectronWindow["Service"],
    ),
    // SAFETY: each test stubs the DesktopUpdates members its recovery flow reaches.
    Layer.succeed(
      DesktopUpdates.DesktopUpdates,
      input.updates as DesktopUpdates.DesktopUpdates["Service"],
    ),
  );
};

const checkResult = (state: DesktopUpdateState) => ({ checked: true, state });

it.effect.each([
  { visible: false, started: false, closeMain: false },
  { visible: true, started: false, closeMain: false },
  { visible: true, started: true, closeMain: false },
  { visible: true, started: false, closeMain: true },
])("closes recovery safely with closeMain=$closeMain", ({ visible, started, closeMain }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const checked = yield* Deferred.make<void>();
      const remembered = yield* Deferred.make<void>();
      const shouldRecover = !visible || !started;
      const closed = Promise.withResolvers<void>();
      const loaded: string[] = [];
      const appListeners = new Map<string, AppListener>();
      const mainListeners = new Map<string, () => void>();
      let closeCount = 0;
      let mainVisible = visible;

      const main: Electron.BrowserWindow = fakeWindow({
        isDestroyed: () => false,
        isVisible: () => mainVisible,
        on: (event: string, listener: (...args: never[]) => void) => {
          mainListeners.set(event, listener);

          return main;
        },
        once: (event: string, listener: (...args: never[]) => void) => {
          mainListeners.set(event, listener);

          return main;
        },
      });

      const mainRef = yield* Ref.make(Option.some(main));

      const recoveryWebContents: Electron.WebContents = fakeWebContents({
        setWindowOpenHandler: () => {},
        on: () => recoveryWebContents,
      });

      const recovery: Electron.BrowserWindow = fakeWindow({
        isDestroyed: () => false,
        close: () => {
          closeCount++;
          closed.resolve();
        },
        loadURL: (url: string) => {
          loaded.push(url);

          return Promise.resolve();
        },
        once: () => recovery,
        webContents: recoveryWebContents,
      });

      const state = yield* DesktopState.DesktopState;

      if (started)
        yield* SubscriptionRef.set(
          state.primaryBackendStartup,
          DesktopState.PrimaryBackendStartup.Ready(),
        );
      yield* listen.pipe(
        Effect.provide(
          recoveryLayer({
            fileSystem: FileSystem.layerNoop({
              readFileString: () => Effect.succeed("0.1.2"),
              writeFileString: () => Deferred.succeed(remembered, undefined).pipe(Effect.asVoid),
            }),
            appListeners,
            window: {
              main: Ref.get(mainRef),
              create: () => Effect.succeed(recovery),
            },
            updates: {
              subscribe: Effect.succeed({
                latest: updateState({ status: "disabled" }),
                changes: Stream.empty,
              }),
              check: () =>
                Deferred.succeed(checked, undefined).pipe(
                  Effect.as(checkResult(updateState({ status: "disabled" }))),
                ),
            },
          }),
        ),
      );
      appListeners.get("browser-window-created")?.({}, main);

      if (started) yield* Deferred.await(remembered);
      yield* SubscriptionRef.set(
        state.primaryBackendStartup,
        DesktopState.PrimaryBackendStartup.Failing({
          reason: "Server failed before readiness",
          managedPolicy: false,
          output: "Failure details",
        }),
      );
      yield* Deferred.await(checked);
      expect(loaded.length).toBe(shouldRecover ? 1 : 0);

      if (shouldRecover) {
        expect(decodeURIComponent(loaded[0]!)).toContain("Failure details");

        if (closeMain) yield* Ref.set(mainRef, Option.none());
        yield* SubscriptionRef.set(
          state.primaryBackendStartup,
          DesktopState.PrimaryBackendStartup.Ready(),
        );
        yield* Deferred.await(remembered);

        if (closeMain || !visible) {
          expect(closeCount).toBe(0);

          if (closeMain) {
            yield* Ref.set(mainRef, Option.some(main));
            mainVisible = false;
            appListeners.get("browser-window-created")?.({}, main);
          }

          mainListeners.get("ready-to-show")?.();
          expect(closeCount).toBe(0);
          mainVisible = true;
          const show = mainListeners.get("show");
          expect(show).toBeDefined();
          show!();
        }

        yield* Effect.promise(() => closed.promise);
        expect(closeCount).toBe(1);
      }
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect("installs the build the update action downloaded, not the one it offered", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const installed = yield* Deferred.make<string>();
      const shown = yield* Deferred.make<void>();
      let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;

      const recoveryWebContents: Electron.WebContents = fakeWebContents({
        setWindowOpenHandler: () => {},
        on: (_event: string, listener: (...args: never[]) => void) => {
          // SAFETY: listen registers only will-navigate here, which Electron calls with (event, url).
          navigate = listener as typeof navigate;
          Deferred.doneUnsafe(shown, Effect.void);

          return recoveryWebContents;
        },
      });

      const recovery: Electron.BrowserWindow = fakeWindow({
        isDestroyed: () => false,
        loadURL: () => Promise.resolve(),
        once: () => recovery,
        webContents: recoveryWebContents,
      });

      const offered = updateState({ status: "available", availableVersion: "0.1.4" });
      const state = yield* DesktopState.DesktopState;
      yield* listen.pipe(
        Effect.provide(
          recoveryLayer({
            fileSystem: FileSystem.layerNoop({ readFileString: () => Effect.succeed("0.1.3") }),
            window: {
              main: Effect.succeedNone,
              create: () => Effect.succeed(recovery),
            },
            updates: {
              subscribe: Effect.succeed({ latest: offered, changes: Stream.empty }),
              check: () => Effect.succeed(checkResult(offered)),
              getState: Effect.succeed(offered),
              // A release published since the offer: the download fetches it instead.
              download: Effect.succeed({
                accepted: true,
                completed: true,
                state: updateState({ status: "downloaded", downloadedVersion: "0.1.5" }),
              }),
              installPrepared: (version: string) =>
                Deferred.succeed(installed, version).pipe(
                  Effect.as({ accepted: true, completed: true, failed: false, state: offered }),
                ),
            },
          }),
        ),
      );
      yield* SubscriptionRef.set(
        state.primaryBackendStartup,
        DesktopState.PrimaryBackendStartup.Failing({
          reason: "Server failed before readiness",
          managedPolicy: false,
          output: "Failure details",
        }),
      );
      yield* Deferred.await(shown);
      navigate!({ preventDefault: () => {} }, "https://startup-recovery.invalid/update");
      expect(yield* Deferred.await(installed)).toBe("0.1.5");
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect("a closing recovery window does not forget the one that replaced it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const remembered = yield* Deferred.make<void>();

      const makeRecovery = Effect.gen(function* () {
        const shown = yield* Deferred.make<void>();
        const listeners = new Map<string, () => void>();
        let closeCount = 0;

        const webContents: Electron.WebContents = fakeWebContents({
          setWindowOpenHandler: () => {},
          on: () => webContents,
        });

        const window: Electron.BrowserWindow = fakeWindow({
          isDestroyed: () => false,
          close: () => {
            closeCount++;
          },
          loadURL: (_url: string) => {
            Deferred.doneUnsafe(shown, Effect.void);

            return Promise.resolve();
          },
          once: (event: string, listener: (...args: never[]) => void) => {
            listeners.set(event, listener);

            return window;
          },
          webContents,
        });

        return { window, listeners, shown, closeCount: () => closeCount };
      });

      const first = yield* makeRecovery;
      const second = yield* makeRecovery;
      const created = [first.window, second.window];
      const appListeners = new Map<string, AppListener>();
      const mainListeners = new Map<string, () => void>();
      let mainVisible = true;

      const main: Electron.BrowserWindow = fakeWindow({
        isDestroyed: () => false,
        isVisible: () => mainVisible,
        on: (event: string, listener: (...args: never[]) => void) => {
          mainListeners.set(event, listener);

          return main;
        },
      });

      const failing = DesktopState.PrimaryBackendStartup.Failing({
        reason: "Server failed before readiness",
        managedPolicy: false,
        output: "Failure details",
      });

      const state = yield* DesktopState.DesktopState;
      yield* listen.pipe(
        Effect.provide(
          recoveryLayer({
            fileSystem: FileSystem.layerNoop({
              readFileString: () => Effect.succeed("0.1.2"),
              writeFileString: () => Deferred.succeed(remembered, undefined).pipe(Effect.asVoid),
            }),
            appListeners,
            window: {
              main: Effect.succeedSome(main),
              create: () => Effect.sync(() => created.shift()!),
            },
            updates: {
              subscribe: Effect.succeed({
                latest: updateState({ status: "disabled" }),
                changes: Stream.empty,
              }),
              check: () => Effect.succeed(checkResult(updateState({ status: "disabled" }))),
            },
          }),
        ),
      );
      appListeners.get("browser-window-created")?.({}, main);

      yield* SubscriptionRef.set(state.primaryBackendStartup, failing);
      yield* Deferred.await(first.shown);
      yield* SubscriptionRef.set(
        state.primaryBackendStartup,
        DesktopState.PrimaryBackendStartup.Ready(),
      );
      yield* Deferred.await(remembered);
      expect(first.closeCount()).toBe(1);

      // The backend fails again while the main window is hidden, before the first window's
      // "closed" event arrives.
      mainVisible = false;
      yield* SubscriptionRef.set(state.primaryBackendStartup, failing);
      yield* Deferred.await(second.shown);
      first.listeners.get("closed")?.();

      mainVisible = true;
      yield* SubscriptionRef.set(
        state.primaryBackendStartup,
        DesktopState.PrimaryBackendStartup.Ready(),
      );
      mainListeners.get("show")?.();
      expect(second.closeCount()).toBe(1);
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);
