import {
  type OrchestrationMessageContext,
  type OrchestrationV2CodingConfirmationRoute,
  PROJECT_ROUTE_MESSAGE_MAX_LENGTH,
  type ProjectId,
  type ProjectRouteResult,
  type ProjectRouteSkipReason,
} from "@t3tools/contracts";

/** Why an Auto first send went out as a chat without Jev's decision. */
export type ProjectRouteNotice = ProjectRouteSkipReason;

/** What a New draft's first send starts: the project Jev picks, a chat, or one chosen project. */
export type DraftProjectChoice =
  | { readonly kind: "auto" }
  | { readonly kind: "chat" }
  | { readonly kind: "project"; readonly projectId: ProjectId };

export interface ProjectRouteTarget {
  readonly projectId: ProjectId;
  /** Why the message goes to this project: a chosen project, or Jev's score. */
  readonly route: OrchestrationV2CodingConfirmationRoute;
}

export type ProjectRoutePlan =
  /** Chat chosen, or Auto with no project to route to, Jev not asked, or only unknown matches. No notice. */
  | { readonly kind: "chat" }
  /** Auto, Jev answered with no match. The chat's first message is flagged. */
  | { readonly kind: "noMatch" }
  /** Auto, routing off or Jev failed. A chat, with a notice naming the cause. */
  | { readonly kind: "skipped"; readonly notice: ProjectRouteNotice }
  /** The chosen project, or Jev's best known match. */
  | { readonly kind: "project"; readonly target: ProjectRouteTarget };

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
  /** Whether this client knows any project Jev could route to. */
  readonly hasProjects: boolean;
  readonly permitted: boolean;
  readonly message: string | null;
}): boolean {
  return (
    input.choice.kind === "auto" &&
    input.serverRoutingEnabled &&
    input.hasProjects &&
    input.permitted &&
    input.message !== null
  );
}

/** Where a New draft's first message goes. Auto reaches a project only when Jev picked it. */
export function planFirstSend(input: {
  readonly choice: DraftProjectChoice;
  /** Jev's answer, or null when Jev was not asked. */
  readonly routeResult: ProjectRouteResult | null;
  /** The environment's projectRouting.enabled. Off + Auto is a "disabled" skip. */
  readonly routingEnabled: boolean;
  readonly knownProjectIds: ReadonlySet<ProjectId>;
}): ProjectRoutePlan {
  const { routeResult, knownProjectIds } = input;
  const choice = effectiveDraftProjectChoice(input.choice, knownProjectIds);

  if (choice.kind === "chat") return { kind: "chat" };

  if (choice.kind === "project") {
    return { kind: "project", target: { projectId: choice.projectId, route: { kind: "picked" } } };
  }

  if (knownProjectIds.size === 0) return { kind: "chat" };

  if (!input.routingEnabled) return { kind: "skipped", notice: "disabled" };

  if (routeResult === null) return { kind: "chat" };

  if (routeResult.skipped !== undefined) return { kind: "skipped", notice: routeResult.skipped };

  if (routeResult.matches.length === 0) return { kind: "noMatch" };

  // Matches this client doesn't know mean a stale project list, not that nothing fits.
  const match = routeResult.matches.find(({ projectId }) => knownProjectIds.has(projectId));

  return match === undefined
    ? { kind: "chat" }
    : {
        kind: "project",
        target: { projectId: match.projectId, route: { kind: "jev", score: match.score } },
      };
}

const emptyContext: OrchestrationMessageContext = { version: 1, records: [] };

/** The first message of a routed thread carries Jev's score, whether or not it had other context. */
export function withProjectRoute(
  context: OrchestrationMessageContext | undefined,
  score: number,
): OrchestrationMessageContext {
  return { ...(context ?? emptyContext), projectRoute: { score } };
}

/** The first message of a no-match chat carries the flag the card reads. */
export function withProjectRouteNoMatch(
  context: OrchestrationMessageContext | undefined,
): OrchestrationMessageContext {
  return { ...(context ?? emptyContext), projectRouteNoMatch: true };
}
