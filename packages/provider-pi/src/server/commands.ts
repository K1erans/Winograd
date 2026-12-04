import { type ServerProviderSkill, type ServerProviderSlashCommand } from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";

import { piRecordField, type PiRpcValue } from "./rpc.ts";

// Pi RPC get_commands omits TUI builtins. Advertise /compact so T3 can map it to RPC compact.
const PI_COMPACT_SLASH_COMMAND: ServerProviderSlashCommand = {
  name: "compact",
  description: "Summarize the conversation and reduce context usage",
  input: { hint: "Optional instructions" },
};

export interface PiCompactCommand {
  readonly customInstructions?: string;
}

export function parsePiCompactCommand(text: string): PiCompactCommand | null {
  const trimmed = text.trim();

  if (trimmed === "/compact") return {};

  if (!trimmed.startsWith("/compact")) return null;
  const rest = trimmed.slice("/compact".length);

  if (rest.length === 0) return {};

  if (!/^\s/.test(rest)) return null;
  const customInstructions = rest.trim();

  return customInstructions.length === 0 ? {} : { customInstructions };
}

export function withPiBuiltinSlashCommands(
  commands: ReadonlyArray<ServerProviderSlashCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  return [PI_COMPACT_SLASH_COMMAND, ...commands.filter((command) => command.name !== "compact")];
}

export interface PiDiscoveredCommands {
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
}

function normalizePiSkillScope(scope: string | undefined): string | undefined {
  if (scope === undefined) return undefined;
  const normalized = scope.trim().toLowerCase();

  if (normalized === "global" || normalized === "personal") return "user";

  if (normalized === "workspace" || normalized === "local") return "project";

  return scope;
}

interface MutablePiSkill {
  name: string;
  path: string;
  enabled: true;
  description?: string;
  scope?: string;
  displayName?: string;
  shortDescription?: string;
}

export function parsePiDiscoveredCommands(data: PiRpcValue): PiDiscoveredCommands {
  const commands = piRecordField(data, "commands");

  if (!Array.isArray(commands)) return { slashCommands: [], skills: [] };
  const slashCommands: Array<ServerProviderSlashCommand> = [];
  const skills: Array<ServerProviderSkill> = [];

  for (const command of commands) {
    const commandName = trimmedRecordString(command, "name");

    if (commandName === undefined || commandName.length === 0) continue;
    const description = trimmedRecordString(command, "description");

    if (trimmedRecordString(command, "source") === "skill") {
      const name = commandName.startsWith("skill:")
        ? commandName.slice("skill:".length)
        : commandName;

      if (name.length === 0) continue;
      const sourceInfo = piRecordField(command, "sourceInfo");
      const commandInterface = piRecordField(command, "interface");

      const path =
        trimmedRecordString(sourceInfo, "path") ??
        trimmedRecordString(command, "path") ??
        `pi:skill:${name}`;

      const scope = normalizePiSkillScope(
        trimmedRecordString(sourceInfo, "scope") ?? trimmedRecordString(command, "location"),
      );

      const displayName =
        trimmedRecordString(command, "displayName") ??
        trimmedRecordString(sourceInfo, "displayName") ??
        trimmedRecordString(commandInterface, "displayName");

      const shortDescription =
        trimmedRecordString(command, "shortDescription") ??
        trimmedRecordString(sourceInfo, "shortDescription") ??
        trimmedRecordString(commandInterface, "shortDescription");

      const skill: MutablePiSkill = { name, path, enabled: true };

      if (description !== undefined) skill.description = description;

      if (scope !== undefined) skill.scope = scope;

      if (displayName !== undefined) skill.displayName = displayName;

      if (shortDescription !== undefined) skill.shortDescription = shortDescription;
      skills.push(skill);
      continue;
    }

    slashCommands.push(
      description === undefined ? { name: commandName } : { name: commandName, description },
    );
  }

  return { slashCommands, skills };
}

const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;

/** Where to load every listed skill that is not turned off; a skill without a real file path cannot be loaded by path. */
export function piSkillPathsExcluding(
  skills: ReadonlyArray<ServerProviderSkill>,
  disabledSkills: ReadonlyArray<string>,
): ReadonlyArray<string> {
  return [
    ...new Set(
      skills.flatMap((skill) =>
        !disabledSkills.includes(skill.name) && ABSOLUTE_PATH.test(skill.path) ? [skill.path] : [],
      ),
    ),
  ];
}

function trimmedRecordString(input: PiRpcValue, key: string): string | undefined {
  const value = piRecordField(input, key);

  return Predicate.isString(value) && value.trim().length > 0 ? value.trim() : undefined;
}
