import {
  OrchestrationDispatchCommandError,
  OrchestrationV2ThreadLaunchError,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const isOrchestrationDispatchCommandError = Schema.is(OrchestrationDispatchCommandError);
const isOrchestrationV2ThreadLaunchError = Schema.is(OrchestrationV2ThreadLaunchError);

export function wasBootstrapThreadDeleted(cause: unknown): boolean {
  return (
    isOrchestrationDispatchCommandError(cause) && cause.bootstrapThreadDisposition === "deleted"
  );
}

export function wasBootstrapThreadNotCreated(cause: unknown): boolean {
  return (
    isOrchestrationDispatchCommandError(cause) && cause.bootstrapThreadDisposition === "not-created"
  );
}

export function wasLaunchThreadIdTaken(error: unknown): boolean {
  return isOrchestrationV2ThreadLaunchError(error) && error.threadIdTaken === true;
}
