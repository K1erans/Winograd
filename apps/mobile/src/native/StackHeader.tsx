import {
  NavigationContext,
  NavigationRouteContext,
  type ParamListBase,
} from "@react-navigation/native";
import type {
  NativeStackNavigationOptions,
  NativeStackNavigationProp,
} from "@react-navigation/native-stack";
import { isValidElement, use, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import {
  NativeWorkspaceTabActivityContext,
  WorkspaceSlotOptionsContext,
} from "./v5-workspace-context";
import type { ColorValue } from "react-native";
import { Predicate } from "effect";

export {
  nativeHeaderScrollEdgeEffects,
  type NativeHeaderScrollEdgeEffects,
  type NativeTopScrollEdgeEffect,
} from "./scrollEdgeEffects";

export type AppNativeStackNavigationOptions = Omit<
  NativeStackNavigationOptions,
  "headerTintColor" | "unstable_headerLeftItems" | "unstable_headerRightItems"
> & {
  readonly nativeContentInsetHorizontally?: boolean;
  readonly headerTintColor?: string | ColorValue;
  readonly unstable_headerCenterItems?: unknown;
  readonly unstable_headerLeftItems?: unknown;
  readonly unstable_headerRightItems?: unknown;
  readonly unstable_headerSubtitle?: unknown;
  readonly unstable_headerToolbarItems?: unknown;
  readonly unstable_navigationItemStyle?: unknown;
  readonly unstable_headerMinimizationBehavior?: unknown;
};

function useNativeStackNavigation(): NativeStackNavigationProp<ParamListBase> | null {
  const navigation = use(NavigationContext);

  // SAFETY: these helpers run only inside native-stack screens, whose navigation context holds
  // a native-stack navigation prop.
  return navigation ? (navigation as NativeStackNavigationProp<ParamListBase>) : null;
}

function normalizeScreenOptions(
  options: AppNativeStackNavigationOptions | undefined,
): NativeStackNavigationOptions | undefined {
  if (!options) {
    return options;
  }

  // SAFETY: the extra keys are unstable_* header props native-stack reads at runtime without
  // typing them, and headerTintColor is converted below to the string native-stack types.
  const normalized = { ...options } as NativeStackNavigationOptions;

  if (normalized.headerTintColor !== undefined) {
    normalized.headerTintColor = String(normalized.headerTintColor);
  }

  return normalized;
}

const identityIds = new WeakMap<WeakKey, number>();
let nextIdentityId = 0;

function identitySignature(value: string | WeakKey): string {
  if (Predicate.isString(value)) return value;

  let id = identityIds.get(value);

  if (id === undefined) {
    id = nextIdentityId++;
    identityIds.set(value, id);
  }

  return `identity:${id}`;
}

function optionsSignature<T>(value: T, seen = new WeakSet<object>()): string {
  if (value === null) return "null";

  if (Predicate.isBoolean(value) || Predicate.isNumber(value) || Predicate.isString(value)) {
    return JSON.stringify(value);
  }

  if (Predicate.isUndefined(value)) return "undefined";

  if (Predicate.isFunction(value)) {
    // Compare factory source; inline references change every render and would loop setOptions.
    return `function:${Function.prototype.toString.call(value)}`;
  }

  if (Predicate.isSymbol(value)) return `symbol:${String(value)}`;

  if (Predicate.isBigInt(value)) return `bigint:${String(value)}`;

  if (Predicate.isObjectOrArray(value)) {
    if (isValidElement(value)) {
      // Elements are recreated on every render, so compare what they render.
      return `element:${identitySignature(value.type)}:${String(value.key)}:${optionsSignature(value.props, seen)}`;
    }

    // React tags elements, component types and contexts with `$$typeof`; their other
    // fields are React internals. In development an element's `_owner` is a fiber that
    // reaches the whole tree, including contexts that hold their default value outside
    // render, and React Navigation's NavigationStateContext default throws when read.
    if ("$$typeof" in value) return identitySignature(value);

    if (seen.has(value)) return "[circular]";
    seen.add(value);

    if (Array.isArray(value)) {
      return `[${value.map((entry) => optionsSignature(entry, seen)).join(",")}]`;
    }

    // Ignore mutable native refs when comparing static screen options.
    if ("current" in value) return "[ref]";

    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${optionsSignature(value[key], seen)}`)
      .join(",")}}`;
  }

  return String(value);
}

// Return values pass through the wrappers untouched; `void` only keeps them opaque here.
type OptionFunction = (...args: ReadonlyArray<never>) => void;

function stabilizeOptionFunctions<T>(
  value: T,
  path: string,
  latestFunctions: Map<string, OptionFunction>,
  wrappers: Map<string, OptionFunction>,
  seen = new WeakSet<object>(),
): T {
  if (Predicate.isFunction(value)) {
    // SAFETY: any function accepts arguments typed `never`, and its result is only forwarded.
    latestFunctions.set(path, value as OptionFunction);
    let wrapper = wrappers.get(path);

    if (!wrapper) {
      wrapper = (...args) => {
        return latestFunctions.get(path)?.(...args);
      };

      wrappers.set(path, wrapper);
    }

    // SAFETY: the wrapper forwards every call to the latest function stored at this path,
    // so it stands in for `value` with the same call signature.
    return wrapper as T;
  }

  if (Array.isArray(value)) {
    if (seen.has(value)) return value;
    seen.add(value);

    // SAFETY: mapping keeps the array's length and replaces each entry with its stabilized
    // equivalent of the same type.
    return value.map((entry, index) =>
      stabilizeOptionFunctions(entry, `${path}[${index}]`, latestFunctions, wrappers, seen),
    ) as T;
  }

  if (Predicate.isObjectOrArray(value)) {
    if (seen.has(value) || "current" in value || "$$typeof" in value) return value;
    seen.add(value);

    // SAFETY: the copy keeps every own key and replaces each value with its stabilized
    // equivalent of the same type.
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        stabilizeOptionFunctions(entry, `${path}.${key}`, latestFunctions, wrappers, seen),
      ]),
    ) as T;
  }

  return value;
}

/**
 * Sets the current screen's options. Inside a workspace tab slot they're kept for that slot, so
 * slots rendering the same route never overwrite each other's header.
 */
export function useScreenOptionsWriter() {
  const navigation = useNativeStackNavigation();
  const setSlotOptions = use(WorkspaceSlotOptionsContext)?.set;
  const routeKey = use(NavigationRouteContext)?.key;

  return useMemo(() => {
    if (setSlotOptions && routeKey !== undefined)
      return (options: NativeStackNavigationOptions) => setSlotOptions(routeKey, options);

    return navigation
      ? (options: NativeStackNavigationOptions) => navigation.setOptions(options)
      : null;
  }, [navigation, routeKey, setSlotOptions]);
}

export function NativeStackScreenOptions(props: {
  readonly options?: AppNativeStackNavigationOptions;
  /** Reapply factories when captured data changes; source equality misses asynchronous menu content. */
  readonly optionsVersion?: unknown;
  readonly listeners?: Record<string, (event: never) => void>;
  readonly name?: string;
}) {
  const navigation = useNativeStackNavigation();
  const setOptions = useScreenOptionsWriter();
  const tabActivity = use(NativeWorkspaceTabActivityContext);
  const tabActive = tabActivity ? tabActivity.active || tabActivity.headerOnly === true : true;
  const lastAppliedOptionsSignatureRef = useRef<string | undefined>(undefined);
  const latestOptionFunctionsRef = useRef(new Map<string, OptionFunction>());
  const optionFunctionWrappersRef = useRef(new Map<string, OptionFunction>());

  // Stabilizing records each factory's latest closure, so it runs in the commit
  // phase: a render React discards must not leak its closures into the header.
  // It runs before the tab check so wrappers already installed in an inactive
  // tab's header still call the newest closures.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes stabilized header options to the navigator after commit so discarded renders leave no closures
  useLayoutEffect(() => {
    const normalizedOptions = normalizeScreenOptions(props.options);

    const stableOptions = normalizedOptions
      ? stabilizeOptionFunctions(
          normalizedOptions,
          "options",
          latestOptionFunctionsRef.current,
          optionFunctionWrappersRef.current,
        )
      : undefined;

    if (!tabActive) {
      lastAppliedOptionsSignatureRef.current = undefined;

      return;
    }

    if (!setOptions || !normalizedOptions) {
      return;
    }

    const signature = optionsSignature([stableOptions, props.optionsVersion]);

    if (lastAppliedOptionsSignatureRef.current === signature) {
      return;
    }

    lastAppliedOptionsSignatureRef.current = signature;
    // React Navigation keeps a screen's descriptor while its options are shallowly equal. The
    // stabilized factories keep their identity, so one whose output changed needs a new wrapper
    // to reach the header.
    optionFunctionWrappersRef.current = new Map();
    setOptions(
      stabilizeOptionFunctions(
        normalizedOptions,
        "options",
        latestOptionFunctionsRef.current,
        optionFunctionWrappersRef.current,
      ),
    );
  }, [setOptions, props.options, props.optionsVersion, tabActive]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes the given listeners to navigator events for the screen's lifetime
  useEffect(() => {
    if (!navigation || !props.listeners) {
      return;
    }

    // SAFETY: listener keys are native-stack event names chosen by the screen; addListener's
    // event map cannot be expressed for a dynamic record.
    const subscriptions = Object.entries(props.listeners).map(([eventName, listener]) =>
      navigation.addListener(eventName as never, listener as never),
    );

    return () => {
      for (const unsubscribe of subscriptions) {
        unsubscribe();
      }
    };
  }, [navigation, props.listeners]);

  return null;
}
