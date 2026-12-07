import * as Predicate from "effect/Predicate";

import { type AppLink, parseAppLink } from "./appLinks.ts";

/**
 * The thread a tapped notification opens, from the relay's `{ environmentId, threadId, deepLink }`
 * body (apps/mobile's extractAgentNotificationDeepLink). Only thread links are followed.
 */
export function notificationLinkFromBody(body: string): AppLink | null {
  let data: unknown;

  try {
    data = JSON.parse(body);
  } catch {
    return null;
  }

  if (!Predicate.isObject(data)) return null;
  const { deepLink, environmentId, threadId } = data;

  if (Predicate.isString(deepLink) && !/[?#]/.test(deepLink)) {
    const link = parseAppLink(deepLink);

    if (link?.kind === "thread") return link;
  }

  if (
    Predicate.isString(environmentId) &&
    environmentId.length > 0 &&
    Predicate.isString(threadId) &&
    threadId.length > 0
  ) {
    return { kind: "thread", environmentId, threadId };
  }

  return null;
}
