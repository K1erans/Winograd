export type DebugLogFields = {
  readonly [field: string]: string | number | boolean | null | undefined;
};

export interface DebugLogger {
  readonly isEnabled: () => boolean;
  readonly log: (event: string, data?: DebugLogFields, cause?: unknown) => void;
}

type DebugGlobal = typeof globalThis & {
  readonly __T3_DEBUG__?: boolean | ReadonlyArray<string>;
};

export function createDebugLogger(namespace: string): DebugLogger {
  const isEnabled = () => {
    // SAFETY: `__T3_DEBUG__` is only set by hand from a dev console; both shapes are re-checked below.
    const filter = (globalThis as DebugGlobal).__T3_DEBUG__;

    return filter === true || (Array.isArray(filter) && filter.includes(namespace));
  };

  const log = (event: string, data?: DebugLogFields, cause?: unknown) => {
    if (!isEnabled()) {
      return;
    }

    if (data === undefined && cause === undefined) {
      console.log(`[t3-${namespace}] ${event}`);
    } else if (cause === undefined) {
      console.log(`[t3-${namespace}] ${event}`, data);
    } else {
      console.log(`[t3-${namespace}] ${event}`, data, cause);
    }
  };

  return { isEnabled, log };
}
