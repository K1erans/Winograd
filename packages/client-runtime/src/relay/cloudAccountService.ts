import * as Data from "effect/Data";
import * as Predicate from "effect/Predicate";

import { reportAtomCommandResult, settlePromise } from "../state/runtime.ts";

/**
 * The slice of a Clerk instance the account service needs. Clerk emits on
 * every resource change (token refreshes, profile edits), so the service
 * dedupes emissions down to account changes.
 */
export interface CloudAccountSource {
  readonly addListener: (
    listener: (resources: {
      readonly client?: { readonly id?: string | null | undefined } | null | undefined;
      readonly user?: { readonly id: string } | null | undefined;
    }) => void,
  ) => () => void;
}

/**
 * Clerk's load status cannot prove its API answered: offline it emits an
 * id-less client, and a failed launch fetch emits a "client_init" placeholder
 * built from the session cookie. Only a real /v1/client response has an id.
 */
const isClientFromClerkApi = (
  client: { readonly id?: string | null | undefined } | null | undefined,
) => Boolean(client?.id) && client?.id !== "client_init";

export type CloudAccountStep = Data.TaggedEnum<{
  None: {};
  SignOut: {
    /** Account whose data is removed; null removes data of any account. */
    readonly previousAccountId: string | null;
    readonly isAccountTransition: boolean;
  };
  SignIn: {
    readonly accountId: string;
    /** Signed-in account being replaced; its data is removed before activation. */
    readonly switchFromAccountId: string | null;
    readonly isAccountTransition: boolean;
  };
}>;

export const CloudAccountStep = Data.taggedEnum<CloudAccountStep>();

type CloudAccountSignIn = Data.TaggedEnum.Value<CloudAccountStep, "SignIn">;

/**
 * `previous` is undefined until Clerk's first emission. A first emission that
 * is signed out still cleans up, so data left by an account that signed out
 * while the app was closed does not linger. The service only plans that step
 * once Clerk's API has confirmed the sign-out.
 */
export function planCloudAccountStep(
  previous: string | null | undefined,
  next: string | null,
): CloudAccountStep {
  if (previous === next) return CloudAccountStep.None();
  const isAccountTransition = previous !== undefined;

  if (next === null) {
    return CloudAccountStep.SignOut({ previousAccountId: previous ?? null, isAccountTransition });
  }

  return CloudAccountStep.SignIn({
    accountId: next,
    switchFromAccountId: previous ?? null,
    isAccountTransition,
  });
}

export interface CloudAccountHandlers<S extends CloudAccountSource> {
  /** Synchronously drops every credential so nothing reads the old account during cleanup. */
  readonly deactivate: () => void;
  readonly cleanUp: (input: {
    readonly source: S;
    readonly accountId: string | null;
    /** Whether `accountId` finished activating, so per-account registrations exist. */
    readonly wasActive: boolean;
  }) => Promise<void>;
  /** Async work that must finish before the session is visible (draft restore etc.). */
  readonly prepare?: (input: {
    readonly source: S;
    readonly accountId: string;
    readonly isCurrent: () => boolean;
  }) => Promise<void>;
  readonly activate: (input: {
    readonly source: S;
    readonly accountId: string;
    readonly isAccountTransition: boolean;
  }) => void;
  readonly onSignOutTransition?: () => void;
  /** Releases credentials when the service stops observing a Clerk instance. */
  readonly detach: () => void;
}

export type CloudAccountState = Data.TaggedEnum<{
  Unobserved: {};
  SignedOut: {};
  Activating: { readonly accountId: string };
  Active: { readonly accountId: string };
  /**
   * Activation rejected. The next emission for the same account retries the
   * original step, so a transient failure recovers on Clerk's next resource
   * change (token refreshes emit regularly) without re-requesting onboarding.
   */
  Failed: {
    readonly accountId: string;
    readonly step: CloudAccountSignIn;
    readonly wasActive: boolean;
  };
}>;

export const CloudAccountState = Data.taggedEnum<CloudAccountState>();

export interface CloudAccountService<S extends CloudAccountSource> {
  /**
   * Observes `source` until the returned function runs. Attaching while another
   * source is attached detaches that one first.
   */
  readonly attach: (source: S) => () => void;
  readonly getState: () => CloudAccountState;
}

export function createCloudAccountService<S extends CloudAccountSource>(
  handlers: CloudAccountHandlers<S>,
): CloudAccountService<S> {
  let attached: { readonly source: S; readonly unsubscribe: () => void } | null = null;
  let state: CloudAccountState = CloudAccountState.Unobserved();
  // Bumped on every account change so a superseded activation never applies.
  let generation = 0;
  let tail: Promise<void> = Promise.resolve();

  const enqueue = (label: string, operation: () => Promise<void>) => {
    const run = tail.then(operation, operation);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    void settlePromise(() => run).then((result) => reportAtomCommandResult(result, { label }));
  };

  const observedAccount = (): string | null | undefined =>
    CloudAccountState.$match(state, {
      Unobserved: () => undefined,
      SignedOut: () => null,
      Activating: ({ accountId }) => accountId,
      Active: ({ accountId }) => accountId,
      Failed: ({ accountId }) => accountId,
    });

  const activate = (source: S, step: CloudAccountSignIn, wasActive: boolean) => {
    const activation = generation;
    const isCurrent = () => activation === generation;
    state = CloudAccountState.Activating({ accountId: step.accountId });

    if (step.switchFromAccountId !== null) handlers.deactivate();
    enqueue("cloud account activation", async () => {
      try {
        if (step.switchFromAccountId !== null) {
          await handlers.cleanUp({ source, accountId: step.switchFromAccountId, wasActive });
        }

        if (!isCurrent()) return;
        await handlers.prepare?.({ source, accountId: step.accountId, isCurrent });
      } catch (error) {
        if (isCurrent()) {
          state = CloudAccountState.Failed({ accountId: step.accountId, step, wasActive });
        }

        throw error;
      }

      if (!isCurrent()) return;
      state = CloudAccountState.Active({ accountId: step.accountId });
      handlers.activate({
        source,
        accountId: step.accountId,
        isAccountTransition: step.isAccountTransition,
      });
    });
  };

  const observe = (source: S, next: string | null) => {
    const previousState = state;

    if (CloudAccountState.$is("Failed")(previousState) && previousState.accountId === next) {
      generation += 1;
      activate(source, previousState.step, previousState.wasActive);

      return;
    }

    const step = planCloudAccountStep(observedAccount(), next);

    if (CloudAccountStep.$is("None")(step)) return;
    generation += 1;
    const wasActive = CloudAccountState.$is("Active")(previousState);

    if (CloudAccountStep.$is("SignOut")(step)) {
      state = CloudAccountState.SignedOut();

      if (step.isAccountTransition) handlers.onSignOutTransition?.();
      handlers.deactivate();
      enqueue("cloud account cleanup", () =>
        handlers.cleanUp({ source, accountId: step.previousAccountId, wasActive }),
      );

      return;
    }

    activate(source, step, wasActive);
  };

  const detach = () => {
    if (!attached) return;
    attached.unsubscribe();
    attached = null;
    generation += 1;
    state = CloudAccountState.Unobserved();
    handlers.detach();
  };

  return {
    attach(source) {
      detach();

      const current = {
        source,
        unsubscribe: source.addListener((resources) => {
          // Clerk reports `user: undefined` until it loads; pending sessions
          // still carry a user and count as signed in.
          if (resources.user === undefined) return;
          const next = resources.user?.id ?? null;

          // An unreachable Clerk API at launch looks signed out; stay unobserved
          // until Clerk confirms it, so saved environments survive offline starts.
          if (
            next === null &&
            Predicate.isTagged(state, "Unobserved") &&
            !isClientFromClerkApi(resources.client)
          ) {
            return;
          }

          observe(source, next);
        }),
      };

      attached = current;

      return () => {
        if (attached === current) detach();
      };
    },
    getState: () => state,
  };
}
