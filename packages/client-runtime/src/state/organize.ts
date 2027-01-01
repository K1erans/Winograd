import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createOrganizeEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  // One board per environment: a sweep, an edit, an accept and an undo never race each other.
  const scheduler = createAtomCommandScheduler();

  const concurrency = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };

  // The settings that change the preview live on another page, so each visit reads it fresh.
  const preview = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:organize:preview",
    tag: WS_METHODS.organizePreview,
    staleTimeMs: 0,
  });

  // A sweep, an accept and an undo change which chats are loose.
  const refreshPreview = (
    { environmentId }: { readonly environmentId: EnvironmentId },
    registry: AtomRegistry.AtomRegistry,
  ) => Effect.sync(() => registry.refresh(preview({ environmentId, input: {} })));

  return {
    board: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:organize:board",
      tag: WS_METHODS.organizeSubscribe,
    }),
    preview,
    sweep: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:organize:sweep",
      tag: WS_METHODS.organizeSweep,
      scheduler,
      concurrency,
      onSuccess: refreshPreview,
    }),
    edit: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:organize:edit",
      tag: WS_METHODS.organizeEdit,
      scheduler,
      concurrency,
    }),
    accept: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:organize:accept",
      tag: WS_METHODS.organizeAccept,
      scheduler,
      concurrency,
      onSuccess: refreshPreview,
    }),
    undo: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:organize:undo",
      tag: WS_METHODS.organizeUndo,
      scheduler,
      concurrency,
      onSuccess: refreshPreview,
    }),
  };
}
