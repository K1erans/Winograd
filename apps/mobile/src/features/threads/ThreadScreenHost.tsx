import {
  createContext,
  useContext,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { View } from "react-native";

import { ScreenContent } from "../../components/ui/ScreenContent";
import { ThreadDetailScreen, type ThreadDetailScreenProps } from "./ThreadDetailScreen";
import { Predicate } from "effect";

type ThreadScreenContent =
  | { readonly props: ThreadDetailScreenProps; readonly header?: ReactNode }
  | { readonly fallback: ReactNode; readonly header?: ReactNode };

type Handler = (...args: never[]) => void;

interface HandlerSet {
  readonly thread: string | null;
  latest: ReadonlyMap<string, unknown>;
  readonly stable: Map<string, Handler>;
}

function createThreadScreenStore() {
  let current: ThreadScreenContent | null = null;

  // One function per handler prop that calls the controller's latest handler, so a handler the
  // controller recreates does not re-render the thread screen. Each thread gets its own set, so a
  // send that awaits before calling its handler still reaches the thread it started on.
  let handlers: HandlerSet = { thread: null, latest: new Map(), stable: new Map() };

  const handler = (key: string) => {
    const set = handlers;
    let stable = set.stable.get(key);

    if (stable === undefined) {
      stable = (...args) => {
        const latest = set.latest.get(key);

        return Predicate.isFunction(latest) ? latest(...args) : undefined;
      };

      set.stable.set(key, stable);
    }

    return stable;
  };

  const listeners = new Set<() => void>();

  return {
    getSnapshot: () => current,
    subscribe: (listener: () => void) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    publish: (content: ThreadScreenContent) => {
      let next = content;

      if ("props" in content) {
        const latest = new Map(Object.entries(content.props));
        const thread = threadKey(content.props);

        if (thread !== handlers.thread) handlers = { thread, latest, stable: new Map() };
        else handlers.latest = latest;
        const shown = current !== null && "props" in current ? current : null;
        const shownProps = new Map(Object.entries(shown?.props ?? {}));

        // Controllers rebuild arrays and records with the same contents on most renders; the
        // screen keeps the ones it has, so its memoized feed and composer skip the update.
        // SAFETY: the same keys as `content.props`, each holding its own value, an equal-content
        // value the screen already has, or a handler forwarding to the latest one.
        const props = Object.fromEntries(
          [...latest].map(([key, value]) => [
            key,
            Predicate.isFunction(value)
              ? handler(key)
              : sameContents(shownProps.get(key), value)
                ? shownProps.get(key)
                : value,
          ]),
        ) as ThreadDetailScreenProps;

        const sameProps = shown !== null && shallowEqual(shown.props, props);

        // Unchanged props keep their identity, so only the header re-renders when it alone changed.
        if (sameProps && shown.header === content.header) return;
        next = { props: sameProps ? shown.props : props, header: content.header };
      }

      current = next;

      for (const listener of listeners) listener();
    },
  };
}

function threadKey(props: ThreadDetailScreenProps): string | null {
  const thread: ThreadDetailScreenProps["selectedThread"] | undefined = props.selectedThread;

  return thread === undefined ? null : `${thread.environmentId}:${thread.id}`;
}

function sameContents<Value>(previous: Value, next: Value): boolean {
  if (Object.is(previous, next)) return true;

  if (Array.isArray(previous) && Array.isArray(next)) {
    return previous.length === next.length && previous.every((item, index) => item === next[index]);
  }

  return isPlainRecord(previous) && isPlainRecord(next) && shallowEqual(previous, next);
}

function isPlainRecord<Value>(value: Value): value is Value & object {
  if (!Predicate.isObjectOrArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);

  return prototype === Object.prototype || prototype === null;
}

function shallowEqual<Value extends object>(previous: Value, next: Value): boolean {
  const previousEntries = new Map(Object.entries(previous));
  const nextEntries = Object.entries(next);

  return (
    nextEntries.length === previousEntries.size &&
    nextEntries.every(
      ([key, value]) => previousEntries.has(key) && Object.is(previousEntries.get(key), value),
    )
  );
}

const ThreadScreenContext = createContext<ReturnType<typeof createThreadScreenStore> | null>(null);

function ThreadScreenOutlet() {
  const store = useContext(ThreadScreenContext)!;
  const content = useSyncExternalStore(store.subscribe, store.getSnapshot);

  if (content === null) return null;
  const screenProps = "props" in content ? content.props : null;
  const fallback = "fallback" in content ? content.fallback : null;

  return (
    <>
      {content.header}
      <ScreenContent surface="canvas">
        {screenProps === null ? fallback : <ThreadDetailScreen {...screenProps} />}
      </ScreenContent>
    </>
  );
}

// Controllers can change from draft to live without replacing the native screen,
// the keyboard host, or the editor. Publish before paint to avoid an intermediate frame.
export function ThreadScreenHost({ children }: { readonly children: ReactNode }) {
  const [store] = useState(createThreadScreenStore);

  return (
    <ThreadScreenContext.Provider value={store}>
      {children}
      <View className="flex-1 bg-screen android:bg-header">
        <ThreadScreenOutlet />
      </View>
    </ThreadScreenContext.Provider>
  );
}

/** Handler props reach the screen as stable functions; call them from handlers and effects only. */
export function ThreadScreenBinding({
  header,
  ...props
}: ThreadDetailScreenProps & { readonly header?: ReactNode }) {
  const store = useContext(ThreadScreenContext)!;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the route's thread screen props to the external store the outlet reads
  useLayoutEffect(() => {
    store.publish({ props, header });
  });

  return null;
}

export function ThreadScreenFallback({
  children,
  header,
}: {
  readonly children: ReactNode;
  readonly header?: ReactNode;
}) {
  const store = useContext(ThreadScreenContext)!;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the fallback content and header to the external store the outlet reads
  useLayoutEffect(() => {
    store.publish({ fallback: children, header });
  });

  return null;
}
