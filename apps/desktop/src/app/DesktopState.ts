import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { DatabaseMigrationProgress } from "@t3tools/contracts/server";

import type { BackendStartupFailure } from "../backend/DesktopBackendManager.ts";

/** Startup health of the primary local backend, read by the startup recovery window. */
export type PrimaryBackendStartup = Data.TaggedEnum<{
  Starting: {};
  Ready: {};
  Failing: BackendStartupFailure;
}>;

export const PrimaryBackendStartup = Data.taggedEnum<PrimaryBackendStartup>();

// Only a failed update install hands the app back; a real quit always takes over from it.
type QuitOwner = "none" | "update-install" | "quit";

export class DesktopState extends Context.Service<
  DesktopState,
  {
    readonly isQuitting: Effect.Effect<boolean>;
    /** Returns whether a quit already owned the exit. */
    readonly beginQuit: Effect.Effect<boolean>;
    readonly beginUpdateInstall: Effect.Effect<boolean>;
    /** Returns whether the install still owned the exit, i.e. no quit took over. */
    readonly endUpdateInstall: Effect.Effect<boolean>;
    // A plain quit destroyed every window and waits on shutdown; no restart or install owns the exit.
    readonly quitClosedWindows: Ref.Ref<boolean>;
    // Set by DesktopUpdates.configure, which runs before the first backend start.
    readonly canInstallUpdates: Ref.Ref<boolean>;
    /** True only while keepRunningInTray is on and a tray icon exists. */
    readonly closeToTray: Ref.Ref<boolean>;
    /** Set by DesktopTray, which depends on the window that runs this before it hides on Linux. */
    readonly restoreTrayIcon: Ref.Ref<Effect.Effect<void>>;
    readonly primaryBackendStartup: SubscriptionRef.SubscriptionRef<PrimaryBackendStartup>;
    readonly databaseMigrationProgress: Ref.Ref<DatabaseMigrationProgress | null>;
  }
>()("@t3tools/desktop/app/DesktopState") {}

export const make = Effect.gen(function* () {
  const quitOwner = yield* Ref.make<QuitOwner>("none");

  return DesktopState.of({
    isQuitting: Ref.get(quitOwner).pipe(Effect.map((owner) => owner !== "none")),
    beginQuit: Ref.getAndSet(quitOwner, "quit").pipe(Effect.map((owner) => owner === "quit")),
    beginUpdateInstall: Ref.modify(quitOwner, (owner) =>
      owner === "none" ? [true, "update-install" as const] : [false, owner],
    ),
    endUpdateInstall: Ref.modify(quitOwner, (owner) =>
      owner === "update-install" ? [true, "none" as const] : [false, owner],
    ),
    quitClosedWindows: yield* Ref.make(false),
    canInstallUpdates: yield* Ref.make(false),
    closeToTray: yield* Ref.make(false),
    restoreTrayIcon: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    primaryBackendStartup: yield* SubscriptionRef.make<PrimaryBackendStartup>(
      PrimaryBackendStartup.Starting(),
    ),
    databaseMigrationProgress: yield* Ref.make<DatabaseMigrationProgress | null>(null),
  });
});

export const layer = Layer.effect(DesktopState, make);
