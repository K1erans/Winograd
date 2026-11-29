import type { NotificationContent } from "expo-notifications";
import { Predicate } from "effect";

type AgentNotificationResponse = {
  readonly notification?: {
    readonly request?: {
      readonly identifier?: string;
      readonly content?: Pick<NotificationContent, "data">;
    };
  };
};

function dataFromNotificationResponse(
  response: AgentNotificationResponse,
): NotificationContent["data"] | null {
  const data = response.notification?.request?.content?.data;

  return Predicate.isObjectOrArray(data) ? data : null;
}

function identifierFromNotificationResponse(response: AgentNotificationResponse): string | null {
  const identifier = response.notification?.request?.identifier;

  return Predicate.isString(identifier) ? identifier : null;
}

function encodeThreadDeepLink(input: {
  readonly environmentId: string;
  readonly threadId: string;
}): string | null {
  if (input.environmentId.length === 0 || input.threadId.length === 0) {
    return null;
  }

  try {
    return `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`;
  } catch {
    return null;
  }
}

function normalizeThreadDeepLink(value: string): string | null {
  if (
    value.trim() !== value ||
    value.startsWith("//") ||
    value.includes("?") ||
    value.includes("#")
  ) {
    return null;
  }

  const parts = value.split("/");

  if (parts.length !== 4 || parts[0] !== "" || parts[1] !== "threads") {
    return null;
  }

  try {
    return encodeThreadDeepLink({
      environmentId: decodeURIComponent(parts[2] ?? ""),
      threadId: decodeURIComponent(parts[3] ?? ""),
    });
  } catch {
    return null;
  }
}

export function threadDeepLinkOnScreen(pathname: string): string | null {
  const match = /^\/threads\/([^/]+)\/([^/]+)(?:\/|$)/.exec(pathname);

  if (!match?.[1] || !match[2]) {
    return null;
  }

  return `/threads/${match[1]}/${match[2]}`;
}

export function extractAgentNotificationDeepLink(
  response: AgentNotificationResponse,
): string | null {
  const data = dataFromNotificationResponse(response);
  const deepLink = data?.deepLink;

  if (Predicate.isString(deepLink)) {
    const normalizedDeepLink = normalizeThreadDeepLink(deepLink);

    if (normalizedDeepLink) {
      return normalizedDeepLink;
    }
  }

  const environmentId = data?.environmentId;
  const threadId = data?.threadId;

  if (Predicate.isString(environmentId) && Predicate.isString(threadId)) {
    return encodeThreadDeepLink({ environmentId, threadId });
  }

  return null;
}

export function routeAgentNotificationResponseOnce(input: {
  readonly handledResponseIds: Set<string>;
  readonly response: AgentNotificationResponse;
  readonly navigate: (deepLink: string) => void;
}): void {
  const responseId = identifierFromNotificationResponse(input.response);

  if (responseId && input.handledResponseIds.has(responseId)) {
    return;
  }

  const deepLink = extractAgentNotificationDeepLink(input.response);

  if (deepLink) {
    input.navigate(deepLink);
  }

  if (responseId) {
    input.handledResponseIds.add(responseId);
  }
}
