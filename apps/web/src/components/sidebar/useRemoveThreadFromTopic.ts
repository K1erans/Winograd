import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Predicate from "effect/Predicate";
import { msg, useMessages } from "gt-react";

import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { stackedThreadToast, toastManager } from "../ui/toast";

export function useRemoveThreadFromTopic() {
  const m = useMessages();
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
