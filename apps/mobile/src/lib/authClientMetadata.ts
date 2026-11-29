import type { AuthClientPresentationMetadata } from "@t3tools/contracts";
import * as Device from "expo-device";
import { Platform } from "react-native";
import { Match, type Types } from "effect";

export function authClientMetadata(appVersion?: string): AuthClientPresentationMetadata {
  const osMajorVersion = Number.parseInt(Device.osVersion?.split(".")[0] ?? "", 10);
  const deviceModel = Device.modelName?.trim();

  const metadata: Types.Mutable<AuthClientPresentationMetadata> = {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- product name
    label: "Winograd Mobile",
    deviceType:
      Device.deviceType === Device.DeviceType.TABLET
        ? "tablet"
        : Device.deviceType === Device.DeviceType.PHONE
          ? "mobile"
          : "unknown",
    ...Match.value(Platform.OS).pipe(
      Match.when("ios", () => ({ os: "iOS" })),
      Match.when("android", () => ({ os: "Android" })),
      Match.orElse(() => ({})),
    ),
    surface: "mobile",
  };

  if (Number.isFinite(osMajorVersion) && osMajorVersion > 0)
    metadata.osMajorVersion = osMajorVersion;

  if (deviceModel) metadata.deviceModel = deviceModel;

  if (appVersion) metadata.appVersion = appVersion;

  return metadata;
}
