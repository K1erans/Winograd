// The app as add-on code may see it: threads, projects and a few events, never internal services.
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

export interface AddonThread {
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

export interface AddonProject {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

export type AddonEvent =
  | { readonly kind: "thread.created"; readonly thread: AddonThread }
  | { readonly kind: "turn.started"; readonly thread: AddonThread; readonly turnId: string }
  | {
      readonly kind: "turn.completed";
      readonly thread: AddonThread;
      readonly turnId: string;
      readonly status: "completed" | "failed" | "interrupted";
    }
  | { readonly kind: "thread.settled"; readonly thread: AddonThread }
  | {
      readonly kind: "worktree.created";
      readonly thread: AddonThread | null;
      readonly path: string;
      readonly branch: string | null;
    };

export interface AddonTurn {
  readonly thread: AddonThread;
  readonly prompt: string;
}

export class AddonBridgeError extends Schema.TaggedError<AddonBridgeError>()("AddonBridgeError", {
  operation: Schema.Literals(["getDiff", "sendMessage", "launch"]),
  reason: Schema.Literals(["not-found", "failed"]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason === "not-found"
      ? `Could not ${this.operation}: no such thread or project.`
      : `Could not ${this.operation}.`;
  }
}

export class AddonBridge extends Context.Service<
  AddonBridge,
  {
    readonly getThread: (id: string) => Effect.Effect<AddonThread | undefined>;
    readonly listThreads: (filter?: {
      readonly activeOnly?: boolean;
      readonly projectId?: string;
    }) => Effect.Effect<ReadonlyArray<AddonThread>>;
    /** The current thread first, then each change; undefined once it is gone. */
    readonly watchThread: (id: string) => Stream.Stream<AddonThread | undefined>;
    readonly events: Stream.Stream<AddonEvent>;
    readonly getDiff: (threadId: string) => Effect.Effect<string, AddonBridgeError>;
    readonly sendMessage: (threadId: string, text: string) => Effect.Effect<void, AddonBridgeError>;
    readonly launch: (input: {
      readonly projectId: string;
      readonly prompt: string;
      readonly title?: string;
    }) => Effect.Effect<{ readonly threadId: string }, AddonBridgeError>;
    readonly listProjects: Effect.Effect<ReadonlyArray<AddonProject>>;
    readonly getProject: (id: string) => Effect.Effect<AddonProject | undefined>;
  }
>()("wino/addons/AddonBridge") {}
