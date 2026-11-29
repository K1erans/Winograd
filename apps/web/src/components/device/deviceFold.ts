import type { DeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import { withDeviceHubQuery } from "@t3tools/client-runtime/state/deviceHubAccess";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import { Option } from "effect";

export type AndroidFoldPosture = "closed" | "opened";

export interface AndroidFoldState {
  readonly supported: boolean;
  readonly posture: "closed" | "half_opened" | "opened" | "flipped" | "tent" | null;
  readonly hingeAngle: number | null;
}

export class AndroidFoldError extends Schema.TaggedError<AndroidFoldError>()("AndroidFoldError", {
  message: Schema.String,
  status: Schema.Number,
}) {}

const FoldResponse = Schema.Struct({
  ok: Schema.Literal(true),
  fold: Schema.Struct({
    supported: Schema.Boolean,
    posture: Schema.NullOr(Schema.Literals(["closed", "half_opened", "opened", "flipped", "tent"])),
    hingeAngle: Schema.NullOr(Schema.Finite),
  }),
});

const decodeFoldResponse = Schema.decodeUnknownOption(FoldResponse);
const decodeFoldErrorBody = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }));

const foldRequest = async (
  access: DeviceHubAccess,
  deviceId: string,
  posture?: AndroidFoldPosture,
  signal?: AbortSignal,
): Promise<AndroidFoldState> => {
  const url = withDeviceHubQuery(
    `${access.httpBase}/vendor/serve-emu/api/fold?${new URLSearchParams({ device: deviceId })}`,
    access,
  );

  const init: RequestInit = {
    method: posture ? "POST" : "GET",
    cache: "no-store",
    credentials: access.credentials ? "include" : "same-origin",
  };

  if (posture) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify({ posture });
  }

  if (signal) init.signal = signal;
  const response = await fetch(url, init);

  if (!response.ok) {
    const errorBody = decodeFoldErrorBody(await response.json().catch(() => null));
    throw new AndroidFoldError({
      message: Option.isSome(errorBody)
        ? errorBody.value.error
        : m(msg("Fold command failed ({status}).", { status: response.status })),
      status: response.status,
    });
  }

  const decoded = decodeFoldResponse(await response.json());

  if (Option.isNone(decoded)) throw new Error(m(msg("Unexpected Android fold response.")));

  return decoded.value.fold;
};

export const readAndroidFold = (access: DeviceHubAccess, deviceId: string, signal?: AbortSignal) =>
  foldRequest(access, deviceId, undefined, signal);

export const setAndroidFold = (
  access: DeviceHubAccess,
  deviceId: string,
  posture: AndroidFoldPosture,
  signal?: AbortSignal,
) => foldRequest(access, deviceId, posture, signal);
