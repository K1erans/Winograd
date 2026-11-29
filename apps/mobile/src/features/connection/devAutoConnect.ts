import type { NavigationState, PartialState } from "@react-navigation/native";
import { CommonActions, StackActions } from "@react-navigation/native";
import { Atom } from "effect/reactivity";

import { findLinkedRoute, updateLinkedRoute } from "../../lib/appLinking";
import { rootNavigationRef, whenRootNavigationReady } from "../../lib/rootNavigation";
import { appAtomRegistry } from "../../state/atom-registry";
import { leaveSettingsPage } from "../settings/settings-navigation";
import { workspaceHasColumns } from "../layout/workspace/workspace-selection-store";
import { pairEnvironment } from "../../state/use-remote-environment-registry";
import { Predicate } from "effect";

export type DevAutoConnectAttempt =
  | { readonly pairingUrl: string; readonly status: "connecting" }
  | { readonly pairingUrl: string; readonly status: "failed"; readonly error: string | null };

/** The pairing the dev deep link started, so the form it opens can show its progress. */
export const devAutoConnectAttemptAtom = Atom.make<DevAutoConnectAttempt | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:dev-auto-connect-attempt"),
);

/**
 * What the form opened by `routePairingUrl` shows of the dev auto-connect. Editing or submitting
 * (`dismissed`) hides a failure, but a pairing still running keeps Connect busy, so the user
 * cannot start a second pairing beside it.
 */
export interface AutoConnectReport {
  readonly connecting: boolean;
  readonly error: string | null;
}

export function autoConnectReport(
  attempt: DevAutoConnectAttempt | null,
  routePairingUrl: string,
  dismissed: boolean,
): AutoConnectReport {
  if (attempt === null || routePairingUrl.length === 0 || attempt.pairingUrl !== routePairingUrl) {
    return { connecting: false, error: null };
  }

  if (attempt.status === "connecting") return { connecting: true, error: null };

  return { connecting: false, error: dismissed ? null : attempt.error };
}

// The pairing form is mounted both as a root sheet and inside the settings sheet.
const PAIRING_FORM_ROUTES = ["ConnectionsNew", "SettingsEnvironmentNew"];

async function connect(pairingUrl: string) {
  const attempt: DevAutoConnectAttempt = { pairingUrl, status: "connecting" };
  appAtomRegistry.set(devAutoConnectAttemptAtom, attempt);
  const outcome = await pairEnvironment(pairingUrl);

  // A later link replaced or cleared this attempt; its result belongs to no open form.
  if (appAtomRegistry.get(devAutoConnectAttemptAtom) !== attempt) return;

  if (!outcome.ok) {
    appAtomRegistry.set(devAutoConnectAttemptAtom, {
      pairingUrl,
      status: "failed",
      error: outcome.error,
    });

    return;
  }

  whenRootNavigationReady(() => {
    // A newer link (with or without the flag) owns the form now.
    if (appAtomRegistry.get(devAutoConnectAttemptAtom) !== attempt) return;
    appAtomRegistry.set(devAutoConnectAttemptAtom, null);
    const current = rootNavigationRef.getCurrentRoute()?.name;

    if (current === undefined || !PAIRING_FORM_ROUTES.includes(current)) return;

    // Same exit as the form's own Connect: return to the opener, and on columns show the
    // new environment on Environments instead of an empty detail.
    if (!rootNavigationRef.canGoBack()) rootNavigationRef.dispatch(StackActions.replace("Home"));
    else leaveSettingsPage(rootNavigationRef, workspaceHasColumns(), "SettingsEnvironments");
  });
}

/**
 * `routeFor` makes a pairing an "Add route" to a saved environment, which skips the guard against
 * a pairing taking over that environment's id. Only in-app navigation may set it, never a link.
 */
export function withoutPairingTarget(
  state: PartialState<NavigationState> | undefined,
): PartialState<NavigationState> | undefined {
  return updateLinkedRoute(state, PAIRING_FORM_ROUTES, (route) => {
    if (route.params === undefined || !("routeFor" in route.params)) return route;
    // SAFETY: the `in` check above found routeFor; the rest of the params pass through untouched.
    const { routeFor: _routeFor, ...params } = route.params as { readonly routeFor?: unknown };

    return { ...route, params };
  });
}

/**
 * Pairing links prefill and auto-connect only in development and in mobile:metrics' release
 * bundles, the one production bundle built with the probe flag; store builds never set it.
 */
export const pairingLinksAllowed = () =>
  __DEV__ || process.env.EXPO_PUBLIC_T3_BEHAVIOR_PROBE === "1";

/**
 * `connections/new?pairingUrl=…&autoConnect=1` (or `settings/environment-new?…`) pairs from the
 * link itself, so a remount of the form never pairs twice. Production builds ignore the flag so
 * a link can never pair with an attacker-chosen host.
 */
export function startDevAutoConnect(
  state: PartialState<NavigationState> | undefined,
): PartialState<NavigationState> | undefined {
  if (!pairingLinksAllowed()) return state;
  const route = findLinkedRoute(state, PAIRING_FORM_ROUTES);

  if (route === undefined) return state;

  // SAFETY: pairing form links carry these as optional query params; both are checked below.
  const params = (route.params ?? {}) as {
    readonly autoConnect?: unknown;
    readonly pairingUrl?: unknown;
  };

  const pairingUrl = Predicate.isString(params.pairingUrl) ? params.pairingUrl.trim() : "";

  const autoConnect = params.autoConnect === "1" || params.autoConnect === "true";

  if (autoConnect && pairingUrl.length > 0) {
    void connect(pairingUrl);
  } else {
    // Only links put a pairing URL on the form, so a form opened by any other link starts
    // clean instead of showing an earlier auto-connect's failure for the same URL.
    appAtomRegistry.set(devAutoConnectAttemptAtom, null);
  }

  return state;
}

/**
 * A pairing link that lands on an open pairing form fills that form. React Navigation would push
 * `ConnectionsNew` over the Settings page's `SettingsEnvironmentNew`, stacking two copies of the
 * same form. The form keys on the link's pairing URL, so new params remount it with the prefill.
 */
export function pairingFormLinkAction(
  link: PartialState<NavigationState>,
  current: NavigationState | undefined,
) {
  const linked = findLinkedRoute(link, PAIRING_FORM_ROUTES);
  const open = current?.routes[current.index];

  if (!linked || !current || !open || !PAIRING_FORM_ROUTES.includes(open.name)) return undefined;

  return {
    ...CommonActions.replaceParams(linked.params ?? {}),
    source: open.key,
    target: current.key,
  };
}
