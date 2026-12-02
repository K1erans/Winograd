import type {
  EnvironmentId,
  LocalMirrorFilterOverrides,
  LocalMirrorSafetyValveSummary,
} from "@t3tools/contracts";

export type LocalMirrorSafetyValveDecision =
  | { readonly action: "cancel" }
  | { readonly action: "proceed" }
  | {
      readonly action: "exclude-directory";
      readonly directoryPath: string;
      readonly nextFilter: LocalMirrorFilterOverrides;
    };

export interface LocalMirrorSafetyValveRequest {
  readonly id: number;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly workspaceRoot: string;
  readonly safetyValve: LocalMirrorSafetyValveSummary;
  readonly excludedDirectories: readonly string[];
}

export interface LocalMirrorSafetyValveHostState {
  readonly request: LocalMirrorSafetyValveRequest | null;
  readonly open: boolean;
}

let state: LocalMirrorSafetyValveHostState = { request: null, open: false };
let resolvePending: ((decision: LocalMirrorSafetyValveDecision) => void) | null = null;
let lastRequestId = 0;
const listeners = new Set<() => void>();

function publish(next: LocalMirrorSafetyValveHostState): void {
  state = next;

  for (const listener of listeners) listener();
}

export function readLocalMirrorSafetyValveState(): LocalMirrorSafetyValveHostState {
  return state;
}

export function subscribeLocalMirrorSafetyValveHost(listener: () => void): () => void {
  listeners.add(listener);

  return () => {
    if (!listeners.delete(listener) || listeners.size > 0) return;

    if (state.request !== null) {
      respondToLocalMirrorSafetyValve(state.request.id, { action: "cancel" });
    }
  };
}

export function respondToLocalMirrorSafetyValve(
  requestId: number,
  decision: LocalMirrorSafetyValveDecision,
): void {
  if (state.request?.id !== requestId) return;
  const resolve = resolvePending;
  resolvePending = null;

  if (state.open) publish({ ...state, open: false });
  resolve?.(decision);
}

export function requestLocalMirrorSafetyValveDecision(
  input: Omit<LocalMirrorSafetyValveRequest, "id">,
): Promise<LocalMirrorSafetyValveDecision> {
  if (listeners.size === 0) return Promise.resolve({ action: "cancel" });
  resolvePending?.({ action: "cancel" });
  const request: LocalMirrorSafetyValveRequest = { ...input, id: ++lastRequestId };

  return new Promise((resolve) => {
    resolvePending = resolve;
    publish({ request, open: true });
  });
}
