import type { RelayDeviceRegistrationRequest } from "@t3tools/contracts/relay";
import type { Types } from "effect";

import type { Preferences } from "../../persistence/mobile-preferences";
import { supportsAgentAwarenessPush } from "./capabilities";

// Development builds use sandbox APNs; distribution builds use production APNs.
export function resolveApsEnvironment(appVariant: string | undefined): "sandbox" | "production" {
  return appVariant === "development" ? "sandbox" : "production";
}

export function buildRelayDeviceRegistrationRequest(
  input: {
    readonly deviceId: string;
    readonly label: string;
    readonly appVersion?: string;
    readonly bundleId?: string | undefined;
    readonly apsEnvironment?: "sandbox" | "production" | undefined;
    readonly pushToken?: string | null | undefined;
    readonly pushToStartToken?: string;
    readonly notificationsEnabled: boolean;
    readonly preferences: Preferences;
  } & (
    | { readonly platform?: "ios"; readonly iosMajorVersion: number }
    | {
        readonly platform: "android";
        readonly androidApiLevel: number;
        readonly notificationPermissionGranted: boolean;
      }
  ),
): RelayDeviceRegistrationRequest {
  const pushAvailable = supportsAgentAwarenessPush();

  const liveActivitiesEnabled =
    pushAvailable &&
    input.preferences.liveActivitiesEnabled !== false &&
    (input.platform !== "android" ||
      (input.notificationPermissionGranted && Boolean(input.pushToken)));

  const request: Types.Mutable<RelayDeviceRegistrationRequest> = {
    deviceId: input.deviceId,
    label: input.label,
    platform: input.platform ?? "ios",
    ...(input.platform === "android"
      ? { androidApiLevel: input.androidApiLevel }
      : { iosMajorVersion: input.iosMajorVersion }),
    appVersion: input.appVersion,
    preferences: {
      liveActivitiesEnabled,
      notificationsEnabled: pushAvailable && input.notificationsEnabled,
      notifyOnApproval: true,
      notifyOnInput: true,
      notifyOnCompletion: true,
      notifyOnFailure: true,
    },
  };

  if (input.bundleId) request.bundleId = input.bundleId;

  if (input.apsEnvironment) request.apsEnvironment = input.apsEnvironment;

  if (input.pushToken) request.pushToken = input.pushToken;

  if (input.pushToStartToken) request.pushToStartToken = input.pushToStartToken;

  return request;
}
