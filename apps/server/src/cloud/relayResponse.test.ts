import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import * as HttpClientError from "effect/http/HttpClientError";
import * as Schema from "effect/Schema";
import {
  RelayAuthInvalidError,
  RelayEnvironmentLinkProofExpiredError,
  RelayProtectedError,
} from "@t3tools/contracts/relay";

import {
  filterRelayResponse,
  RelayRequestError,
  relayRequestError,
  shouldRetryRelayRequest,
} from "./relayResponse.ts";
import { Predicate } from "effect";

const encodeRelayError = Schema.encodeSync(RelayProtectedError);

const response = (
  status: number,
  body: string | typeof RelayProtectedError.Encoded,
  headers?: Record<string, string>,
) =>
  HttpClientResponse.fromWeb(
    HttpClientRequest.post("https://relay.example.test/v1/client/environment-links"),
    Predicate.isString(body)
      ? new Response(body, headers ? { status, headers } : { status })
      : Response.json(body, headers ? { status, headers } : { status }),
  );

it("reports a transport failure category without exposing request or cause details", () => {
  const error = relayRequestError(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request: HttpClientRequest.post("https://relay.example.test/link?token=private-token"),
        description: "private transport details",
        cause: new Error("private cause details"),
      }),
    }),
  );

  expect(error).toBeInstanceOf(RelayRequestError);
  expect(error).toMatchObject({ rejection: "unavailable" });
  expect(error.message).toContain("TransportError");
  expect(error.message).toContain("network connection");
  expect(error.message).not.toContain("relay.example.test");
  expect(error.message).not.toContain("private");
  expect(shouldRetryRelayRequest(error)).toBe(true);
});

it.effect("retries an expired link proof but not a revoked bearer, both 401", () =>
  Effect.gen(function* () {
    const expired = yield* filterRelayResponse(
      response(
        401,
        encodeRelayError(
          new RelayEnvironmentLinkProofExpiredError({
            code: "environment_link_proof_expired",
            traceId: "trace-expired",
          }),
        ),
      ),
    ).pipe(Effect.mapError(relayRequestError), Effect.flip);

    const revoked = yield* filterRelayResponse(
      response(
        401,
        encodeRelayError(
          new RelayAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_bearer",
            traceId: "trace-auth",
          }),
        ),
      ),
    ).pipe(Effect.mapError(relayRequestError), Effect.flip);

    expect(expired).toBeInstanceOf(RelayRequestError);
    expect(expired).toMatchObject({ rejection: "unavailable" });
    expect(expired.message).toContain("Relay environment link proof expired");
    expect(expired.message).toContain("date and time");
    expect(expired.message).toContain("Trace ID: trace-expired");
    expect(shouldRetryRelayRequest(expired)).toBe(true);
    expect(revoked).toMatchObject({ rejection: "unauthorized" });
    expect(shouldRetryRelayRequest(revoked)).toBe(false);
  }),
);

it.effect.each([
  { status: 403, attempts: 1 },
  { status: 429, attempts: 2 },
  { status: 503, attempts: 2 },
])("stops rejected startup links but retries temporary failures: $status", ({ status, attempts }) =>
  Effect.gen(function* () {
    let requests = 0;

    const result = yield* Effect.suspend(() => {
      requests++;

      return filterRelayResponse(response(requests === 1 ? status : 200, "{}"));
    }).pipe(
      Effect.mapError(relayRequestError),
      Effect.retry({ while: shouldRetryRelayRequest, times: 1 }),
      Effect.result,
    );

    expect(requests).toBe(attempts);
    expect(result._tag).toBe(attempts === 1 ? "Failure" : "Success");
  }),
);
