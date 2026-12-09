import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ThreadTopicCreateInput,
  ThreadTopicJoinInput,
} from "@t3tools/contracts";
import { Predicate } from "effect";
import { msg } from "gt-react";

import { m } from "../../i18n/messages";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Resolves true once the server grouped the threads; a failure shows a toast and resolves false. */
export function useGroupThreadsIntoTopic() {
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
