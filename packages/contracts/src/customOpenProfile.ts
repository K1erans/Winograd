import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const CUSTOM_OPEN_PROFILE_NAME_MAX_LENGTH = 64;
export const CUSTOM_OPEN_PROFILE_COMMAND_MAX_LENGTH = 512;
export const CUSTOM_OPEN_PROFILE_ARG_MAX_LENGTH = 1024;
export const CUSTOM_OPEN_PROFILE_MAX_ARGS = 64;
export const CUSTOM_OPEN_PROFILE_MAX_COUNT = 32;

export const CustomOpenProfileId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[^\p{Cc}]+$/u),
);

export type CustomOpenProfileId = typeof CustomOpenProfileId.Type;

export const CustomOpenProfileName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CUSTOM_OPEN_PROFILE_NAME_MAX_LENGTH),
);

export type CustomOpenProfileName = typeof CustomOpenProfileName.Type;

export const CustomOpenProfileCommand = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CUSTOM_OPEN_PROFILE_COMMAND_MAX_LENGTH),
  Schema.isPattern(/^[^\p{Cc}]+$/u),
);

export type CustomOpenProfileCommand = typeof CustomOpenProfileCommand.Type;

export const CustomOpenProfileArg = Schema.String.check(
  Schema.isMaxLength(CUSTOM_OPEN_PROFILE_ARG_MAX_LENGTH),
  Schema.isPattern(/^[^\u0000\r\n]*$/u),
);

export type CustomOpenProfileArg = typeof CustomOpenProfileArg.Type;

export const CustomOpenProfile = Schema.Struct({
  id: CustomOpenProfileId,
  name: CustomOpenProfileName,
  command: CustomOpenProfileCommand,
  args: Schema.Array(CustomOpenProfileArg).check(Schema.isMaxLength(CUSTOM_OPEN_PROFILE_MAX_ARGS)),
});

export type CustomOpenProfile = typeof CustomOpenProfile.Type;

export const CustomOpenProfiles = Schema.Array(CustomOpenProfile).check(
  Schema.isMaxLength(CUSTOM_OPEN_PROFILE_MAX_COUNT),
);

export type CustomOpenProfiles = typeof CustomOpenProfiles.Type;

export function dedupeCustomOpenProfiles(
  profiles: ReadonlyArray<CustomOpenProfile>,
): ReadonlyArray<CustomOpenProfile> {
  const seen = new Set<string>();
  const resolved: CustomOpenProfile[] = [];

  for (const profile of profiles) {
    if (seen.has(profile.id)) continue;
    seen.add(profile.id);
    resolved.push(profile);
  }

  return resolved;
}

export function findCustomOpenProfile(
  profiles: ReadonlyArray<CustomOpenProfile>,
  id: string | undefined,
): CustomOpenProfile | undefined {
  return id === undefined ? undefined : profiles.find((profile) => profile.id === id);
}
