import type { JsonValue } from "e2e";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const RpcExitEnvelope = Schema.TaggedStruct("Exit", {
  requestId: Schema.Union([Schema.String, Schema.Number]),
  exit: Schema.Json,
});

const RpcSuccessExit = Schema.TaggedStruct("Success", {
  value: Schema.Json,
});

const RpcFailureExit = Schema.TaggedStruct("Failure", {
  cause: Schema.Array(Schema.Json),
});

const RpcFailReason = Schema.TaggedStruct("Fail", {
  error: Schema.Json,
});

const RpcInterruptReason = Schema.TaggedStruct("Interrupt", {
  fiberId: Schema.Number,
});

const encodeOptionNone = Schema.encodeSync(Schema.toCodecJson(Schema.Option(Schema.Never)));

/** Encoded Effect `Option.none()` wire payload for browser RPC mocks. */
export const encodedOptionNone = encodeOptionNone(Option.none());

/** Encoded Effect RPC `Exit` frame template; spread with `requestId` and `exit` in page scripts. */
export const rpcExitFrame = (requestId: string | number = "", exit: Schema.Json = null) =>
  RpcExitEnvelope.make({ requestId, exit });

/** Encoded Effect `Exit.succeed` payload; spread with `value` in page scripts when dynamic. */
export const rpcSuccessExit = (value: Schema.Json = null) => RpcSuccessExit.make({ value });

/** Encoded Effect `Cause.fail` reason; spread with `error` in page scripts when dynamic. */
export const rpcFailReason = (error: Schema.Json = null) => RpcFailReason.make({ error });

/** Encoded Effect `Cause.interrupt` reason. */
export const rpcInterruptReason = (fiberId: number) => RpcInterruptReason.make({ fiberId });

/** Encoded Effect `Exit.failCause` payload from encoded cause reasons. */
export const rpcFailureExit = (cause: ReadonlyArray<Schema.Json>) =>
  RpcFailureExit.make({ cause: [...cause] });

/** Encoded Effect `Exit.fail` payload for a single encoded error. */
export const rpcFailExit = (error: Schema.Json) => rpcFailureExit([rpcFailReason(error)]);

export type RpcWireJson = JsonValue;
