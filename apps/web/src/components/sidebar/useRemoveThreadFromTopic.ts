import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Predicate } from "effect";
import { msg } from "gt-react";

import { m } from "../../i18n/messages";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Takes a thread out of its topic for good; the server keeps it out of later grouping. */
export function useRemoveThreadFromTopic() {
  const removeFromTopic = useOrchestrationCommand(threadEnvironment.removeThreadFromTopic, {
    reportFailure: false,
  });

  return async (threadRef: ScopedThreadRef) => {
    const result = await removeFromTopic({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });

    if (Predicate.isTagged(result, "Failure") && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to remove thread from topic")),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
        }),
      );
    }
  };
}
