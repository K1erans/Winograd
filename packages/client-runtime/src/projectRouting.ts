import {
  type OrchestrationMessageContext,
  type OrchestrationV2CodingConfirmationRoute,
  PROJECT_ROUTE_MESSAGE_MAX_LENGTH,
  type ProjectId,
  type ProjectRouteResult,
} from "@t3tools/contracts";

export type ProjectRouteNotice = "missingKey" | "keyRejected" | "unavailable";

/** A routed New chat starts at most this many threads, one per project. */
const MAX_ROUTED_PROJECTS = 3;

/** What a New draft's first send starts: Jev or the last-used project decides, a chat, or one project. */
export type DraftProjectChoice =
  | { readonly kind: "auto" }
  | { readonly kind: "chat" }
  | { readonly kind: "project"; readonly projectId: ProjectId };

export interface ProjectRouteTarget {
  readonly projectId: ProjectId;
  /** Why the message goes to this project: a chosen project, Jev's score, or the last-used fallback. */
  readonly route: OrchestrationV2CodingConfirmationRoute;
}

export type ProjectRoutePlan =
  | { readonly kind: "chat"; readonly notice: ProjectRouteNotice | null }
  | {
      readonly kind: "projects";
      /** Best first. One target unless Jev matched several (at most MAX_ROUTED_PROJECTS). */
      readonly targets: readonly [ProjectRouteTarget, ...ProjectRouteTarget[]];
      /** Why Jev did not decide, when the send fell back to the last-used project. */
      readonly notice: ProjectRouteNotice | null;
    };

/** The text Jev reads: the message trimmed and cut to the limit, or null when there is none to read. */
export function projectRouteMessage(text: string): string | null {
  let message = text.trim();

  if (message.length > PROJECT_ROUTE_MESSAGE_MAX_LENGTH) {
    message = message.slice(0, PROJECT_ROUTE_MESSAGE_MAX_LENGTH);
    const last = message.charCodeAt(message.length - 1);

    // A cut between the halves of a surrogate pair would leave half a character.
    if (last >= 0xd800 && last <= 0xdbff) message = message.slice(0, -1);
    message = message.trimEnd();
  }

  return message === "" ? null : message;
}

/** The send the app may start in a project: a New draft's first, plain, single-model send. */
export function isRoutableFirstSend(input: {
  readonly isFirstSendFromDraft: boolean;
  readonly isScratchProject: boolean;
  readonly isMultiModelSend: boolean;
  readonly isPlainAutoSend: boolean;
}): boolean {
  return (
    input.isFirstSendFromDraft &&
    input.isScratchProject &&
    !input.isMultiModelSend &&
    input.isPlainAutoSend
  );
}

/** A chosen project this machine does not know is treated as Auto. */
export function effectiveDraftProjectChoice(
  choice: DraftProjectChoice,
  knownProjectIds: ReadonlySet<ProjectId>,
): DraftProjectChoice {
  return choice.kind === "project" && !knownProjectIds.has(choice.projectId)
    ? { kind: "auto" }
    : choice;
}

export function shouldAskJev(input: {
  readonly choice: DraftProjectChoice;
  readonly serverRoutingEnabled: boolean;
  readonly permitted: boolean;
  readonly message: string | null;
}): boolean {
  return (
    input.choice.kind === "auto" &&
    input.serverRoutingEnabled &&
    input.permitted &&
    input.message !== null
  );
}

/** Where a New draft's first message goes: a chat, one chosen project, Jev's matches, or the last-used project. */
export function planFirstSend(input: {
  readonly choice: DraftProjectChoice;
  /** Jev's answer, or null when Jev was not asked. */
  readonly routeResult: ProjectRouteResult | null;
  readonly knownProjectIds: ReadonlySet<ProjectId>;
  /** The last-used project in this environment, or null when there is none. */
  readonly fallbackProjectId: ProjectId | null;
}): ProjectRoutePlan {
  const { routeResult, knownProjectIds } = input;
  const choice = effectiveDraftProjectChoice(input.choice, knownProjectIds);

  if (choice.kind === "chat") return { kind: "chat", notice: null };

  if (choice.kind === "project") {
    return {
      kind: "projects",
      targets: [{ projectId: choice.projectId, route: { kind: "picked" } }],
      notice: null,
    };
  }

  const seen = new Set<ProjectId>();

  const matches = (routeResult?.matches ?? []).filter((match) => {
    if (!knownProjectIds.has(match.projectId) || seen.has(match.projectId)) return false;
    seen.add(match.projectId);

    return true;
  });

  const [primary, ...others] = matches
    .slice(0, MAX_ROUTED_PROJECTS)
    .map((match): ProjectRouteTarget => ({
      projectId: match.projectId,
      route: { kind: "jev", score: match.score },
    }));

  if (primary) {
    return {
      kind: "projects",
      targets: [primary, ...others],
      notice: null,
    };
  }

  const skipped = routeResult?.skipped;

  if (routeResult !== null && skipped === undefined) return { kind: "chat", notice: null };

  const notice = skipped === undefined || skipped === "disabled" ? null : skipped;

  const fallback =
    input.fallbackProjectId !== null && knownProjectIds.has(input.fallbackProjectId)
      ? input.fallbackProjectId
      : null;

  return fallback === null
    ? { kind: "chat", notice }
    : {
        kind: "projects",
        targets: [{ projectId: fallback, route: { kind: "last_used" } }],
        notice,
      };
}

/** The first message of a routed thread carries Jev's score, whether or not it had other context. */
export function withProjectRoute(
  context: OrchestrationMessageContext | undefined,
  score: number,
): OrchestrationMessageContext {
  return { ...(context ?? { version: 1, records: [] }), projectRoute: { score } };
}
