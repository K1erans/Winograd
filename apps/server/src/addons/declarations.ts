// The add-on API as type declarations, written beside the add-ons so an editor can complete it
// with no node_modules. authoring.ts holds the same shapes for the host; keep the two in step.
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const DECLARATIONS_FILE = "t3-addons.d.ts";

const DECLARATIONS = `// Written by the T3 Code server on start; your changes here are replaced.
// Add \`/// <reference path="./t3-addons.d.ts" />\` at the top of an add-on file to use it.

declare namespace T3Addon {
  type Json = string | number | boolean | null | ReadonlyArray<Json> | { readonly [key: string]: Json };

  /** "250ms", "30s", "5m", "1h", "2d". */
  type Duration = string;

  interface SchemaType<A> {
    readonly Type: A;
  }

  interface OptionalField<A> {
    readonly Type: A;
    readonly "~optional": true;
  }

  type StructType<F> = {
    readonly [K in keyof F as F[K] extends OptionalField<any> ? never : K]: F[K] extends SchemaType<infer A> ? A : never;
  } & {
    readonly [K in keyof F as F[K] extends OptionalField<any> ? K : never]?: F[K] extends OptionalField<infer A> ? A : never;
  };

  /** A plain JSON Schema object, as another way to describe an op's input. */
  interface JsonSchema {
    readonly type?: string;
    readonly properties?: { readonly [key: string]: JsonSchema };
    readonly required?: ReadonlyArray<string>;
    readonly [keyword: string]: unknown;
  }

  type SettingField =
    | { kind: "text"; label: string; description?: string; placeholder?: string; multiline?: boolean; default?: string }
    | { kind: "number"; label: string; description?: string; min?: number; max?: number; step?: number; default?: number }
    | { kind: "boolean"; label: string; description?: string; default?: boolean }
    | { kind: "select"; label: string; description?: string; options: ReadonlyArray<string>; default?: string }
    | { kind: "secret"; label: string; description?: string };

  /** Every setting but the secrets, defaults filled in. */
  type Settings<S> = [S] extends [never] ? { readonly [key: string]: string | number | boolean } : {
    readonly [K in keyof S as S[K] extends { kind: "secret" } ? never : K]: S[K] extends { kind: "number" }
      ? number
      : S[K] extends { kind: "boolean" }
        ? boolean
        : string;
  };

  interface Thread {
    readonly id: string;
    readonly title: string;
    readonly projectId: string;
    readonly projectName: string | null;
    readonly branch: string | null;
    readonly worktreePath: string | null;
    readonly status: "idle" | "running" | "waiting" | "error";
    readonly settled: boolean;
    readonly archived: boolean;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly lastActivityAt: string | null;
    readonly turnCount: number;
  }

  interface Project {
    readonly id: string;
    readonly name: string;
    readonly path: string;
  }

  type Event =
    | { readonly kind: "thread.created"; readonly thread: Thread }
    | { readonly kind: "turn.started"; readonly thread: Thread; readonly turnId: string }
    | { readonly kind: "turn.completed"; readonly thread: Thread; readonly turnId: string; readonly status: "completed" | "failed" | "interrupted" }
    | { readonly kind: "thread.settled"; readonly thread: Thread }
    | { readonly kind: "worktree.created"; readonly thread: Thread | null; readonly path: string; readonly branch: string | null };

  interface StoreReader {
    get<A = Json>(key: string): A | undefined;
    list(prefix?: string): ReadonlyArray<string>;
  }

  interface Store extends StoreReader {
    /** Kept on disk unless \`persist: false\`; gone after \`ttl\`. Rows, views and CSS follow. */
    set(key: string, value: unknown, options?: { persist?: boolean; ttl?: Duration }): Promise<void>;
    delete(key: string): Promise<void>;
  }

  type DesktopResult = { readonly delivered: true } | { readonly delivered: false; readonly reason: "no-desktop-host" };

  /** \`Context\` alone, as a helper's parameter, has settings of any name. */
  interface Context<S = never> {
    readonly settings: Settings<S>;
    readonly secrets: { get(key: string): Promise<string | undefined> };
    readonly store: Store;
    readonly threads: {
      get(id: string): Promise<Thread | undefined>;
      list(filter?: { activeOnly?: boolean; projectId?: string }): Promise<ReadonlyArray<Thread>>;
      getDiff(threadId: string): Promise<string>;
      sendMessage(threadId: string, text: string): Promise<void>;
      launch(input: { projectId: string; prompt: string; title?: string }): Promise<{ readonly threadId: string }>;
    };
    readonly projects: {
      list(): Promise<ReadonlyArray<Project>>;
      get(id: string): Promise<Project | undefined>;
    };
    readonly desktop: {
      notify(input: { title: string; body?: string; threadId?: string }): Promise<DesktopResult>;
      setTrayBadge(count: number | null): Promise<DesktopResult>;
      openWindow(input: { threadId?: string; viewId?: string }): Promise<DesktopResult>;
      isAvailable(): boolean;
    };
    readonly log: { info(message: string): void; warn(message: string): void; error(message: string): void };
    /** Aborted on reload, disable, remove and shutdown. */
    readonly signal: AbortSignal;
  }

  type UiEffect =
    | { kind: "copy"; text: string }
    | { kind: "toast"; message: string; tone?: "info" | "success" | "error" }
    | { kind: "openView"; viewId: string }
    | { kind: "openExternal"; url: string };

  type Icon = "activity" | "alert-triangle" | "check" | "clock" | "cpu" | "database" | "eye" | "git-branch" | "git-pull-request" | "globe" | "hash" | "info" | "link" | "rocket" | "star" | "tag" | "terminal" | "user" | "x" | "zap";

  type Tone = "default" | "muted" | "success" | "warning" | "danger";

  interface Op<I, S> {
    access: "read" | "write";
    /** Also offer it to agents as the MCP tool \`addon_<id>_<op>\`; a name over 64 characters is left out. */
    mcp?: { description: string };
    input?: SchemaType<I> | JsonSchema;
    /** Returns plain JSON data. */
    run(ctx: Context<S>, input: I): unknown;
  }

  type RowAction<O> =
    | { label: string; effect: UiEffect }
    // The op's result is whatever its run returned.
    | { label: string; op: keyof O & string; input?: unknown; onSuccess?: (data: any) => UiEffect | null | undefined };

  interface Row<O> {
    value: string | number;
    subtext?: string;
    icon?: Icon;
    tone?: Tone;
    link?: string;
    actions?: ReadonlyArray<RowAction<O>>;
  }

  type Trigger<O, Title extends string> = {
    [K in keyof O & string]: { id: string; op: K; onSuccess?: (data: any) => UiEffect | null | undefined } & (
      | { scope: "thread"; input?: (thread: Thread) => O[K] | null }
      | { scope: "global"; input?: () => O[K] | null }
    ) & {
      [T in Title]: string;
    };
  }[keyof O & string];

  type View<S> =
    | { id: string; title: string; scope: "thread"; slot: "right-panel"; html: string; props?: (input: { thread: Thread; store: StoreReader; settings: Settings<S> }) => unknown }
    | { id: string; title: string; scope: "global"; slot: "page"; html: string; props?: (input: { store: StoreReader; settings: Settings<S> }) => unknown };

  type TurnAnswer = { action: "allow" } | { action: "block"; reason?: string } | { action: "rewrite"; prompt: string };

  interface Definition<S, O> {
    /** Lowercase letters, digits and dashes; the file is named \`<id>.ts\`. */
    id: string;
    name: string;
    description?: string;
    settings?: S;
    ops?: { [K in keyof O]: Op<O[K], S> };
    ui?: {
      /** Defaults to the form when there are settings. */
      settingsPage?: { kind: "form" } | { kind: "iframe"; html: string };
      css?: (input: { store: StoreReader; settings: Settings<S> }) => string;
      threadDetails?: ReadonlyArray<{ id: string; label: string; row: (input: { thread: Thread; store: StoreReader; settings: Settings<S> }) => Row<O> | null }>;
      views?: ReadonlyArray<View<S>>;
      commands?: ReadonlyArray<Trigger<O, "title">>;
      desktopMenu?: ReadonlyArray<Trigger<O, "label">>;
    };
    triggers?: {
      schedules?: ReadonlyArray<{
        id: string;
        /** \`every\` is at least 10s. */
        when: { every: Duration } | { cron: string };
        overlap?: "skip" | "queue";
        /** At most 5m; 60s when left out. */
        timeout?: Duration;
        run: (ctx: Context<S>) => unknown;
      }>;
      hooks?: {
        onEvent?: (ctx: Context<S>, event: Event) => unknown;
        beforeTurnSend?: {
          /** At most 30s; 3s when left out. */
          timeout?: Duration;
          onTimeout?: "allow" | "block";
          run: (ctx: Context<S>, turn: { thread: Thread; prompt: string }) => TurnAnswer | Promise<TurnAnswer>;
        };
      };
      providers?: ReadonlyArray<{ id: string; label: string; runtimeEnforcement: "native" | "client-boundary"; createAdapter: (ctx: Context<S>) => unknown }>;
    };
  }
}

declare const T3: {
  addon<const S extends { readonly [key: string]: T3Addon.SettingField } = {}, O = {}>(definition: T3Addon.Definition<S, O>): T3Addon.Definition<S, O>;
};

/** effect/Schema, of which this declares the common part. */
declare const Schema: {
  readonly String: T3Addon.SchemaType<string>;
  readonly Number: T3Addon.SchemaType<number>;
  readonly Boolean: T3Addon.SchemaType<boolean>;
  readonly Null: T3Addon.SchemaType<null>;
  readonly Unknown: T3Addon.SchemaType<unknown>;
  Literal<const L extends string | number | boolean | null>(literal: L): T3Addon.SchemaType<L>;
  Literals<const L extends ReadonlyArray<string | number | boolean | null>>(literals: L): T3Addon.SchemaType<L[number]>;
  Array<A>(item: T3Addon.SchemaType<A>): T3Addon.SchemaType<ReadonlyArray<A>>;
  NullOr<A>(schema: T3Addon.SchemaType<A>): T3Addon.SchemaType<A | null>;
  Union<const M extends ReadonlyArray<T3Addon.SchemaType<any>>>(members: M): T3Addon.SchemaType<M[number]["Type"]>;
  Record<V>(key: T3Addon.SchemaType<string>, value: T3Addon.SchemaType<V>): T3Addon.SchemaType<{ readonly [key: string]: V }>;
  Struct<const F extends { readonly [key: string]: T3Addon.SchemaType<any> }>(fields: F): T3Addon.SchemaType<T3Addon.StructType<F>>;
  optionalKey<A>(schema: T3Addon.SchemaType<A>): T3Addon.OptionalField<A>;
  optional<A>(schema: T3Addon.SchemaType<A>): T3Addon.OptionalField<A | undefined>;
  readonly [member: string]: unknown;
};
`;

/** Writes the declarations into the add-ons folder, replacing what is there. */
export const writeAddonDeclarations = Effect.fn("AddonHost.writeDeclarations")(function* (
  addonsDir: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  yield* fileSystem.writeFileString(path.join(addonsDir, DECLARATIONS_FILE), DECLARATIONS);
});
