import { EnvironmentHttpApi } from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Tracer from "effect/Tracer";
import type * as Types from "effect/Types";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpTraceContext from "effect/http/HttpTraceContext";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as Metrics from "../observability/Metrics.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as RelayDeliveryProof from "./RelayDeliveryProof.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import { Predicate } from "effect";

/** The relay enforces the same cap. */
export const WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;

// The relay records this outcome header.
const WEBHOOK_OUTCOME_HEADER = "x-t3-hook-outcome";

const json = (
  status: number,
  body: Record<string, string>,
  outcome: string,
  headers?: Record<string, string>,
) =>
  HttpServerResponse.jsonUnsafe(body, {
    status,
    headers: { ...headers, [WEBHOOK_OUTCOME_HEADER]: outcome },
  });

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "webhooks",
  Effect.fnUntraced(function* (handlers) {
    const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
    const relayDeliveryProof = yield* RelayDeliveryProof.RelayDeliveryProof;
    const workflows = yield* Workflows.Workflows;
    const managedPolicy = yield* ManagedPolicy.ManagedPolicy;

    /**
     * The endpoint is raw so the signature is checked over the exact body
     * bytes; the service checks the token and signature.
     */
    // Only verified relay deliveries join a trace; direct requests keep their existing context.
    const handler = Effect.fnUntraced(function* ({
      params,
      request,
    }: {
      readonly params: { readonly hookId: string; readonly token: string };
      readonly request: HttpServerRequest.HttpServerRequest;
    }) {
      // The router answers HEAD with the GET route; link checkers probe with HEAD.
      if (request.method === "HEAD") {
        return json(405, { error: "method_not_allowed" }, "method_not_allowed", {
          allow: "GET, POST, PUT, PATCH",
        });
      }

      const contentLength = Number(request.headers["content-length"] ?? "0");

      if (!Number.isFinite(contentLength) || contentLength > WEBHOOK_MAX_BODY_BYTES) {
        return json(413, { error: "body_too_large" }, "body_too_large");
      }

      // Chunked requests carry no content-length, so the reader itself is capped.
      const body = yield* request.arrayBuffer.pipe(
        Effect.map((buffer) => new Uint8Array(buffer)),
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          ByteSize.bytes(WEBHOOK_MAX_BODY_BYTES),
        ),
        Effect.option,
      );

      const tooLarge = (error: string) =>
        Metrics.increment(Metrics.webhookDeliveriesTotal, {
          outcome: "body_too_large",
          source: request.headers["x-t3-relay-delivery-id"] ? "relay" : "direct",
        }).pipe(Effect.as(json(413, { error }, "body_too_large")));

      if (Option.isNone(body)) return yield* tooLarge("body_too_large_or_unreadable");

      if (body.value.byteLength > WEBHOOK_MAX_BODY_BYTES) {
        return yield* tooLarge("body_too_large");
      }

      const headers: Record<string, string> = {};

      for (const [name, value] of Object.entries(request.headers)) {
        // Webhook senders do not use cookies, so the request a task reads carries none.
        if (Predicate.isString(value) && name.toLowerCase() !== "cookie") {
          headers[name.toLowerCase()] = value;
        }
      }

      const queryIndex = request.url.indexOf("?");
      // The relay's delivery id and receive time count only with its signed
      // proof; the URL can also be called directly. The receive time matters
      // for requests the relay held while we were offline.
      const relay = yield* relayDeliveryProof.verify({ headers, hookId: params.hookId });
      const relayDeliveryId = Option.isSome(relay) ? relay.value.deliveryId : undefined;
      const relayReceivedAt = Option.isSome(relay) ? relay.value.receivedAt : undefined;

      // A relay delivery joins the relay's trace, and goes to the T3 Connect
      // tracer with it. Anyone else's traceparent is never trusted.
      const relayParent = Option.isSome(relay)
        ? HttpTraceContext.fromHeaders(request.headers)
        : Option.none<Tracer.ExternalSpan>();

      if (params.hookId.startsWith(Workflows.HOOK_PREFIX)) {
        if (ManagedPolicy.deniedBy(managedPolicy, "webhookTasks") !== undefined) {
          return json(403, { error: "blocked_by_policy" }, "blocked_by_policy");
        }

        // Answered only once the run is stored, so a sender that hears nothing may send again.
        const started = yield* workflows
          .deliver(
            relayDeliveryId
              ? {
                  hookId: params.hookId,
                  token: params.token,
                  request: {
                    method: request.method,
                    headers,
                    query: queryIndex === -1 ? "" : request.url.slice(queryIndex + 1),
                    body: new TextDecoder().decode(body.value),
                  },
                  deliveryId: `relay:${relayDeliveryId}`,
                }
              : {
                  hookId: params.hookId,
                  token: params.token,
                  request: {
                    method: request.method,
                    headers,
                    query: queryIndex === -1 ? "" : request.url.slice(queryIndex + 1),
                    body: new TextDecoder().decode(body.value),
                  },
                },
          )
          .pipe(Effect.result);

        if (Result.isFailure(started)) {
          if (Predicate.isTagged(started.failure, "WorkflowInputError")) {
            return json(
              400,
              { error: "invalid_request", problem: started.failure.problem },
              "invalid",
            );
          }

          if (Predicate.isTagged(started.failure, "WorkflowHookBusyError")) {
            return json(429, { error: "rate_limited" }, "rate_limited", { "retry-after": "60" });
          }

          yield* Effect.logWarning("Workflow hook delivery failed", { hookId: params.hookId });

          return json(500, { error: "internal_error" }, "error");
        }

        return Option.isNone(started.success)
          ? json(404, { error: "hook_not_found" }, "not_found")
          : json(202, { runId: started.success.value.runId }, "accepted");
      }

      const webhookRequest: Types.Mutable<ScheduledTaskService.WebhookTriggerRequest> = {
        hookId: params.hookId,
        token: params.token,
        method: request.method,
        path: `${ScheduledTaskService.WEBHOOK_ROUTE_PREFIX}/${encodeURIComponent(params.hookId)}`,
        query: queryIndex === -1 ? "" : request.url.slice(queryIndex + 1),
        headers,
        body: body.value,
        bodyText: new TextDecoder().decode(body.value),
      };

      if (relayDeliveryId) webhookRequest.relayDeliveryId = relayDeliveryId;

      if (relayReceivedAt) webhookRequest.receivedAt = relayReceivedAt;

      const result = yield* scheduledTasks.triggerWebhook(webhookRequest).pipe(
        Option.isSome(relayParent)
          ? (effect) =>
              effect.pipe(Effect.withParentSpan(relayParent.value), withRelayClientTracing)
          : (effect) => effect,
        Effect.catchCause((cause) =>
          Effect.logWarning("Webhook delivery failed").pipe(
            Effect.annotateLogs({ hookId: params.hookId }),
            Effect.andThen(Effect.logDebug("Webhook delivery failure cause", { cause })),
            Effect.as({ _tag: "error" as const }),
          ),
        ),
      );

      return Match.valueTags(result, {
        accepted: (accepted) => json(202, { deliveryId: accepted.deliveryId }, accepted.outcome),
        not_found: () => json(404, { error: "hook_not_found" }, "not_found"),
        rejected_signature: () => json(401, { error: "invalid_signature" }, "rejected_signature"),
        disabled: () => json(409, { error: "hook_disabled" }, "disabled"),
        blocked_by_policy: () => json(403, { error: "blocked_by_policy" }, "blocked_by_policy"),
        rate_limited: (limited) => json(429, { error: limited.outcome }, limited.outcome),
        expired: () => json(410, { error: "delivery_too_old" }, "expired"),
        error: () => json(500, { error: "internal_error" }, "error"),
      });
    });

    return handlers
      .handleRaw("webhookPost", handler)
      .handleRaw("webhookPut", handler)
      .handleRaw("webhookPatch", handler)
      .handleRaw("webhookGet", handler);
  }),
);
