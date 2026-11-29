import { OrchestrationDispatchCommandError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const isOrchestrationDispatchCommandError = Schema.is(OrchestrationDispatchCommandError);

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
