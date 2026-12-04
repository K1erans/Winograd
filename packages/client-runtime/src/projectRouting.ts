import {
  type OrchestrationMessageContext,
  PROJECT_ROUTE_MESSAGE_MAX_LENGTH,
  type ProjectId,
  type ProjectRouteMatch,
  type ProjectRouteResult,
} from "@t3tools/contracts";

export type ProjectRouteNotice = "missingKey" | "keyRejected" | "unavailable";

/** A routed New chat starts at most this many threads, one per project. */
const MAX_ROUTED_PROJECTS = 3;

export type ProjectRoutePlan =
  | { readonly kind: "chat"; readonly notice: ProjectRouteNotice | null }
  | {
      readonly kind: "projects";
      readonly primary: ProjectRouteMatch;
      readonly others: ReadonlyArray<ProjectRouteMatch>;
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

export function shouldRouteFirstSend(input: {
  readonly isFirstSendFromDraft: boolean;
  readonly isScratchProject: boolean;
  readonly serverRoutingEnabled: boolean;
  readonly toggledOn: boolean;
  readonly permitted: boolean;
  readonly isMultiModelSend: boolean;
  readonly isPlainAutoSend: boolean;
  readonly message: string | null;
}): boolean {
  return (
    input.isFirstSendFromDraft &&
    input.isScratchProject &&
    input.serverRoutingEnabled &&
    input.toggledOn &&
    input.permitted &&
    !input.isMultiModelSend &&
    input.isPlainAutoSend &&
    input.message !== null
  );
}

/** Where the message goes: up to three matched projects the client knows, best first, or the chat it already is. */
export function planProjectRoute(
  result: ProjectRouteResult,
  knownProjectIds: ReadonlySet<ProjectId>,
): ProjectRoutePlan {
  const seen = new Set<ProjectId>();

  const matches = result.matches.filter((match) => {
    if (!knownProjectIds.has(match.projectId) || seen.has(match.projectId)) return false;
    seen.add(match.projectId);

    return true;
  });

  const [primary, ...others] = matches.slice(0, MAX_ROUTED_PROJECTS);

  if (primary) return { kind: "projects", primary, others };

  return {
    kind: "chat",
    notice: result.skipped === undefined || result.skipped === "disabled" ? null : result.skipped,
  };
}

/** The first message of a routed thread carries Jev's score, whether or not it had other context. */
export function withProjectRoute(
  context: OrchestrationMessageContext | undefined,
  score: number,
): OrchestrationMessageContext {
  return { ...(context ?? { version: 1, records: [] }), projectRoute: { score } };
}
