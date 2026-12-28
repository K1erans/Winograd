// What add-on code is handed. declarations.ts says the same to an editor; keep the two in step.
import type * as Schema from "effect/Schema";

import type { AddonProject, AddonThread } from "./AddonBridge.ts";

export type AddonSettingsValues = Readonly<Record<string, string | number | boolean>>;

export interface AddonStoreReader {
  get<A = Schema.Json>(key: string): A | undefined;
  list(prefix?: string): ReadonlyArray<string>;
}

export interface AddonStoreWriter extends AddonStoreReader {
  /** `persist` defaults to true; `ttl` is a duration such as "5m". */
  set(
    key: string,
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- add-on code may hand the store anything; `ctx.store.set` checks it is JSON.
    value: unknown,
    options?: { readonly persist?: boolean; readonly ttl?: string },
  ): Promise<void>;
  delete(key: string): Promise<void>;
}

export type AddonDesktopResult =
  | { readonly delivered: true }
  | { readonly delivered: false; readonly reason: "no-desktop-host" };

export interface AddonContext {
  readonly settings: AddonSettingsValues;
  readonly secrets: { get(key: string): Promise<string | undefined> };
  readonly store: AddonStoreWriter;
  readonly threads: {
    get(id: string): Promise<AddonThread | undefined>;
    list(filter?: {
      readonly activeOnly?: boolean;
      readonly projectId?: string;
    }): Promise<ReadonlyArray<AddonThread>>;
    getDiff(threadId: string): Promise<string>;
    sendMessage(threadId: string, text: string): Promise<void>;
    launch(input: {
      readonly projectId: string;
      readonly prompt: string;
      readonly title?: string;
    }): Promise<{ readonly threadId: string }>;
  };
  readonly projects: {
    list(): Promise<ReadonlyArray<AddonProject>>;
    get(id: string): Promise<AddonProject | undefined>;
  };
  readonly desktop: {
    notify(input: {
      readonly title: string;
      readonly body?: string;
      readonly threadId?: string;
    }): Promise<AddonDesktopResult>;
    setTrayBadge(count: number | null): Promise<AddonDesktopResult>;
    openWindow(input: {
      readonly threadId?: string;
      readonly viewId?: string;
    }): Promise<AddonDesktopResult>;
    isAvailable(): boolean;
  };
  readonly log: {
    info(message: string): void;
    warn(message: string): void;
    error(message: string): void;
  };
  /** Aborted on reload, disable, remove and shutdown. */
  readonly signal: AbortSignal;
}

/** What `css`, `row` and `props` are handed; a global view gets no thread. */
export interface AddonRenderInput {
  readonly thread?: AddonThread;
  readonly store: AddonStoreReader;
  readonly settings: AddonSettingsValues;
}
