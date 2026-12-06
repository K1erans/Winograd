import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  ChatFileAttachment,
  INCOGNITO_BROWSER_PROFILE_ID,
  PreviewSessionSnapshot,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { decodeLinkedThreadSurface } from "./linkedThreadSurface";
import { resolveStorage } from "./lib/storage";
import { randomUUID } from "./lib/utils";
import { decodeThreadSurface, type RightPanelSurface } from "./rightPanelStore";
import { Predicate } from "effect";

export type ClosedView =
  | {
      kind: "panel-tab";
      threadRef: ScopedThreadRef;
      surface: Exclude<RightPanelSurface, { kind: "terminal" }>;
    }
  | { kind: "browser"; threadRef: ScopedThreadRef; snapshot: PreviewSessionSnapshot };

export type ClosedViewEntry = ClosedView & { id: string };

interface ClosedViewStoreState {
  entries: ClosedViewEntry[];
  remember: (view: ClosedView) => string;
  defer: (id: string) => void;
  remove: (id: string) => void;
  forget: (view: ClosedView) => void;
}

const sameTarget = (entry: ClosedViewEntry, view: ClosedView): boolean => {
  if (
    entry.kind !== view.kind ||
    scopedThreadKey(entry.threadRef) !== scopedThreadKey(view.threadRef)
  ) {
    return false;
  }

  switch (entry.kind) {
    case "panel-tab":
      return view.kind === "panel-tab" && entry.surface.id === view.surface.id;
    case "browser":
      return view.kind === "browser" && entry.snapshot.tabId === view.snapshot.tabId;
  }
};

const isPersistentView = (entry: ClosedViewEntry) =>
  entry.kind !== "browser" || entry.snapshot.profileId !== INCOGNITO_BROWSER_PROFILE_ID;

const isThreadRef = Schema.is(ScopedThreadRef);
const isSnapshot = Schema.is(PreviewSessionSnapshot);
const isAttachment = Schema.is(ChatFileAttachment);

const isClosedViewEntry = (entry: unknown): entry is ClosedViewEntry => {
  // SAFETY: only a probe; every field is checked below before the guard returns true.
  const view = entry as ClosedViewEntry | null;

  if (!view || !Predicate.isString(view.id) || !isThreadRef(view.threadRef)) return false;

  if (view.kind === "browser") return isSnapshot(view.snapshot);

  if (view.kind !== "panel-tab") return false;
  const surface = view.surface;

  if (!surface || !Predicate.isString(surface.id)) return false;

  switch (surface.kind) {
    case "diff":
    case "files":
    case "pull-requests":
      return surface.id === surface.kind;
    case "preview":
      return surface.resourceId === null || Predicate.isString(surface.resourceId);
    case "file":
      return (
        Predicate.isString(surface.relativePath) &&
        (surface.revealLine === null || Number.isSafeInteger(surface.revealLine)) &&
        Number.isSafeInteger(surface.revealRequestId) &&
        (surface.attachment === undefined || isAttachment(surface.attachment))
      );
    case "device":
      return (
        (surface.title === undefined || Predicate.isString(surface.title)) &&
        (surface.target === undefined ||
          (surface.target !== null &&
            Predicate.isString(surface.target.hostId) &&
            Predicate.isString(surface.target.deviceId) &&
            Predicate.isString(surface.target.name) &&
            (surface.target.platform === "ios" || surface.target.platform === "android")))
      );
    case "thread":
      return Predicate.isString(surface.threadId) && surface.id === `thread:${surface.threadId}`;
    case "linked-thread":
      return (
        (surface.title === null || Predicate.isString(surface.title)) &&
        decodeLinkedThreadSurface(surface)?.id === surface.id
      );
    case "pull-request":
      return (
        Predicate.isString(surface.projectId) &&
        Predicate.isString(surface.repository) &&
        Number.isSafeInteger(surface.number) &&
        surface.number > 0 &&
        (surface.environmentId === undefined || Predicate.isString(surface.environmentId)) &&
        (surface.host === undefined || Predicate.isString(surface.host)) &&
        (surface.url === undefined || Predicate.isString(surface.url))
      );
    case "issue":
      return (
        Predicate.isString(surface.projectId) &&
        Predicate.isString(surface.tracker) &&
        Predicate.isString(surface.scope) &&
        Predicate.isString(surface.key) &&
        (surface.environmentId === undefined || Predicate.isString(surface.environmentId)) &&
        (surface.host === undefined || Predicate.isString(surface.host)) &&
        (surface.url === undefined || Predicate.isString(surface.url))
      );
    case "workflow-run":
      return (
        typeof surface.environmentId === "string" &&
        typeof surface.runId === "string" &&
        typeof surface.title === "string"
      );
    default:
      return false;
  }
};

/** A closed side chat tab saved before its surface became `thread`. */
const isJsonObject = (value: Schema.Json | undefined): value is Schema.JsonObject =>
  Predicate.isObject(value);

const renamedSideChatTab = (entry: Schema.Json): Schema.Json => {
  if (!isJsonObject(entry) || entry.kind !== "panel-tab") return entry;
  const surface = entry.surface;

  if (!isJsonObject(surface) || surface.kind !== "side-chat") return entry;

  return { ...entry, surface: decodeThreadSurface(surface.kind, surface.threadId) };
};

export const useClosedViewStore = create<ClosedViewStoreState>()(
  persist(
    (set) => ({
      entries: [],
      remember: (view) => {
        const id = randomUUID();
        set((state) => ({
          entries: [
            { ...view, id },
            ...state.entries.filter((entry) => !sameTarget(entry, view)),
          ].slice(0, 20),
        }));

        return id;
      },
      defer: (id) =>
        set((state) => {
          const entry = state.entries.find((entry) => entry.id === id);

          return entry
            ? { entries: [...state.entries.filter((entry) => entry.id !== id), entry] }
            : state;
        }),
      remove: (id) =>
        set((state) => ({ entries: state.entries.filter((entry) => entry.id !== id) })),
      forget: (view) =>
        set((state) => {
          const entries = state.entries.filter((entry) => !sameTarget(entry, view));

          return entries.length === state.entries.length ? state : { entries };
        }),
    }),
    {
      name: "t3code:closed-views:v2",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      version: 3,
      migrate: (persisted) => {
        // SAFETY: createJSONStorage hands migrate the JSON.parse output of the stored state.
        const state = persisted as Schema.Json;
        const entries = isJsonObject(state) ? state.entries : undefined;

        return {
          entries: Array.isArray(entries)
            ? entries
                .map(renamedSideChatTab)
                .flatMap((entry) => (isClosedViewEntry(entry) ? [entry] : []))
                .filter(isPersistentView)
            : [],
        };
      },
      partialize: ({ entries }) => ({ entries: entries.filter(isPersistentView) }),
    },
  ),
);
