import {
  CUSTOM_OPEN_PROFILE_ARG_MAX_LENGTH,
  CUSTOM_OPEN_PROFILE_COMMAND_MAX_LENGTH,
  CUSTOM_OPEN_PROFILE_MAX_ARGS,
  CUSTOM_OPEN_PROFILE_MAX_COUNT,
  CUSTOM_OPEN_PROFILE_NAME_MAX_LENGTH,
  CustomOpenProfile,
  CustomOpenProfileArg,
  CustomOpenProfileCommand,
  CustomOpenProfileName,
  type CustomOpenProfileId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export interface CustomOpenProfileDraft {
  readonly name: string;
  readonly command: string;
  readonly argsText: string;
}

export interface CustomOpenProfilePreset {
  readonly name: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

export const CUSTOM_OPEN_PROFILE_PRESETS: ReadonlyArray<CustomOpenProfilePreset> = [
  {
    name: "Emacs",
    command: "ghostty",
    args: ["-e", "emacs", "-nw", "{path}"],
  },
  {
    name: "Neovim",
    command: "ghostty",
    args: ["-e", "nvim", "{path}"],
  },
  {
    name: "Helix",
    command: "ghostty",
    args: ["-e", "hx", "{path}"],
  },
  {
    name: "Custom shell",
    command: "ghostty",
    args: ["--working-directory={dir}"],
  },
];

export type CustomOpenProfileValidationError =
  | "empty-name"
  | "name-too-long"
  | "empty-command"
  | "command-invalid"
  | "too-many-args"
  | "arg-invalid";

export type CustomOpenProfileValidationResult =
  | { readonly ok: true; readonly profile: CustomOpenProfile }
  | { readonly ok: false; readonly error: CustomOpenProfileValidationError };

export function parseProfileArgsLines(argsText: string): ReadonlyArray<string> {
  return argsText.split(/\r?\n/u).filter((line) => line.length > 0);
}

export function formatProfileArgsLines(args: ReadonlyArray<string>): string {
  return args.join("\n");
}

function formatPreviewToken(token: string): string {
  return /\s/u.test(token) ? `"${token.replaceAll('"', '\\"')}"` : token;
}

export function formatProfileCommandPreview(
  profile: Pick<CustomOpenProfile, "command" | "args">,
): string {
  return [profile.command, ...profile.args].map(formatPreviewToken).join(" ");
}

const isProfileName = Schema.is(CustomOpenProfileName);
const isProfileCommand = Schema.is(CustomOpenProfileCommand);
const isProfileArg = Schema.is(CustomOpenProfileArg);
const decodeCustomOpenProfile = Schema.decodeSync(CustomOpenProfile);

export function validateCustomOpenProfileDraft(
  draft: CustomOpenProfileDraft,
  id: CustomOpenProfileId,
): CustomOpenProfileValidationResult {
  const name = draft.name.trim();

  if (name.length === 0) return { ok: false, error: "empty-name" };

  if (name.length > CUSTOM_OPEN_PROFILE_NAME_MAX_LENGTH || !isProfileName(name)) {
    return { ok: false, error: "name-too-long" };
  }

  const command = draft.command.trim();

  if (command.length === 0) return { ok: false, error: "empty-command" };

  if (command.length > CUSTOM_OPEN_PROFILE_COMMAND_MAX_LENGTH || !isProfileCommand(command)) {
    return { ok: false, error: "command-invalid" };
  }

  const args = parseProfileArgsLines(draft.argsText);

  if (args.length > CUSTOM_OPEN_PROFILE_MAX_ARGS) {
    return { ok: false, error: "too-many-args" };
  }

  if (args.some((arg) => arg.length > CUSTOM_OPEN_PROFILE_ARG_MAX_LENGTH || !isProfileArg(arg))) {
    return { ok: false, error: "arg-invalid" };
  }

  return {
    ok: true,
    profile: decodeCustomOpenProfile({
      id,
      name,
      command,
      args,
    }),
  };
}

export function addCustomOpenProfile(
  profiles: ReadonlyArray<CustomOpenProfile>,
  profile: CustomOpenProfile,
): ReadonlyArray<CustomOpenProfile> {
  if (profiles.length >= CUSTOM_OPEN_PROFILE_MAX_COUNT) return profiles;

  return [...profiles, profile];
}

export function updateCustomOpenProfile(
  profiles: ReadonlyArray<CustomOpenProfile>,
  updated: CustomOpenProfile,
): ReadonlyArray<CustomOpenProfile> {
  return profiles.map((profile) => (profile.id === updated.id ? updated : profile));
}

export function deleteCustomOpenProfile(
  profiles: ReadonlyArray<CustomOpenProfile>,
  id: CustomOpenProfileId,
): ReadonlyArray<CustomOpenProfile> {
  return profiles.filter((profile) => profile.id !== id);
}

export function moveCustomOpenProfile(
  profiles: ReadonlyArray<CustomOpenProfile>,
  id: CustomOpenProfileId,
  direction: "up" | "down",
): ReadonlyArray<CustomOpenProfile> {
  const index = profiles.findIndex((profile) => profile.id === id);

  if (index === -1) return profiles;
  const targetIndex = direction === "up" ? index - 1 : index + 1;

  if (targetIndex < 0 || targetIndex >= profiles.length) return profiles;

  const next = [...profiles];
  const [moved] = next.splice(index, 1);
  next.splice(targetIndex, 0, moved!);

  return next;
}
