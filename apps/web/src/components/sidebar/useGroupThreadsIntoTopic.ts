import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadTopicCreateInput, ThreadTopicJoinInput } from "@t3tools/contracts/threadTopics";
import * as Predicate from "effect/Predicate";
import { msg, useMessages } from "gt-react";

import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Resolves true once the server grouped the threads; a failure shows a toast and resolves false. */
export function useGroupThreadsIntoTopic() {
  const m = useMessages();
  const createTopic = useOrchestrationCommand(threadEnvironment.createTopic, {
    reportFailure: false,
  });

  const joinTopic = useOrchestrationCommand(threadEnvironment.joinTopic, { reportFailure: false });

  const settle = (result: AtomCommandResult<unknown, unknown>) => {
    if (!Predicate.isTagged(result, "Failure")) return true;

    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to group threads")),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
        }),
      );
    }

    return false;
  };

  return {
    create: async (environmentId: EnvironmentId, input: ThreadTopicCreateInput) =>
      settle(await createTopic({ environmentId, input })),
    join: async (environmentId: EnvironmentId, input: ThreadTopicJoinInput) =>
      settle(await joinTopic({ environmentId, input })),
  };
}
