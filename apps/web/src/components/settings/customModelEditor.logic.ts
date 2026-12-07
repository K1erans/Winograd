import {
  type BooleanProviderOptionDescriptor,
  type ModelCapabilities,
  ProviderDriverKind,
  type ProviderOptionChoice,
  type ProviderOptionDescriptor,
  type SelectProviderOptionDescriptor,
} from "@t3tools/contracts";
import type * as Types from "effect/Types";
import { type CustomModelDefinition, createModelCapabilities } from "@t3tools/shared/model";
import { mFallback, msg, type M, type Msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

export interface EditorChoice {
  readonly key: string;
  readonly id: string;
  readonly label: string;
  readonly isDefault: boolean;
  readonly description?: string;
}

export interface EditorDescriptor {
  readonly key: string;
  readonly type: "select" | "boolean";
  readonly id: string;
  readonly label: string;
  readonly choices: ReadonlyArray<EditorChoice>;
  readonly currentBooleanValue?: boolean | undefined;
  readonly description?: string | undefined;
}

export interface CustomModelDraft {
  readonly slug: string;
  readonly name: string;
  readonly descriptors: ReadonlyArray<EditorDescriptor>;
}

/** `Label` is `string` once the labels are resolved; the table below holds `msg()` messages. */
export interface DescriptorPreset<Label = string> {
  readonly id: string;
  readonly label: Label;
  readonly type: "select" | "boolean";
  readonly choices?: ReadonlyArray<{ id: string; label: Label; isDefault?: boolean }>;
}

const EFFORT_CHOICES = [
  { id: "low", label: msg({ context: "reasoning level" })`Low` },
  { id: "medium", label: msg({ context: "reasoning level" })`Medium`, isDefault: true },
  { id: "high", label: msg({ context: "reasoning level" })`High` },
  { id: "xhigh", label: msg({ context: "reasoning level" })`Extra High` },
] as const;

export const DESCRIPTOR_PRESETS_BY_KIND: Partial<
  Record<ProviderDriverKind, ReadonlyArray<DescriptorPreset<string | Msg>>>
> = {
  [ProviderDriverKind.make("codex")]: [
    {
      id: "reasoningEffort",
      label: msg({ context: "model option name" })`Reasoning`,
      type: "select",
      choices: EFFORT_CHOICES,
    },
    {
      id: "serviceTier",
      label: msg({ context: "model option name" })`Speed`,
      type: "select",
      choices: [
        { id: "default", label: msg({ context: "speed tier" })`Standard`, isDefault: true },
        { id: "fast", label: msg({ context: "speed tier" })`Fast` },
      ],
    },
  ],
  [ProviderDriverKind.make("claudeAgent")]: [
    {
      id: "effort",
      label: msg({ context: "model option name" })`Reasoning`,
      type: "select",
      choices: [
        { id: "low", label: msg({ context: "reasoning level" })`Low` },
        { id: "medium", label: msg({ context: "reasoning level" })`Medium` },
        { id: "high", label: msg({ context: "reasoning level" })`High`, isDefault: true },
        { id: "xhigh", label: msg({ context: "reasoning level" })`Extra High` },
        { id: "max", label: msg({ context: "reasoning level" })`Max` },
      ],
    },
    { id: "fastMode", label: msg({ context: "model option name" })`Fast Mode`, type: "boolean" },
    { id: "thinking", label: msg({ context: "model option name" })`Thinking`, type: "boolean" },
  ],
  [ProviderDriverKind.make("cursor")]: [
    {
      id: "reasoning",
      label: msg({ context: "model option name" })`Reasoning`,
      type: "select",
      choices: EFFORT_CHOICES,
    },
    { id: "fastMode", label: msg({ context: "model option name" })`Fast Mode`, type: "boolean" },
    { id: "thinking", label: msg({ context: "model option name" })`Thinking`, type: "boolean" },
  ],
  [ProviderDriverKind.make("pi")]: [
    {
      id: "thinking",
      label: msg({ context: "model option name" })`Thinking`,
      type: "select",
      choices: [
        { id: "off", label: msg({ context: "reasoning level" })`Off` },
        { id: "minimal", label: msg({ context: "reasoning level" })`Minimal` },
        { id: "low", label: msg({ context: "reasoning level" })`Low` },
        { id: "medium", label: msg({ context: "reasoning level" })`Medium`, isDefault: true },
        { id: "high", label: msg({ context: "reasoning level" })`High` },
        { id: "xhigh", label: msg({ context: "reasoning level" })`Extra High` },
        { id: "max", label: msg({ context: "reasoning level" })`Max` },
      ],
    },
  ],
  [ProviderDriverKind.make("opencode")]: [
    {
      id: "variant",
      label: msg({ context: "model option name" })`Reasoning`,
      type: "select",
      choices: EFFORT_CHOICES,
    },
    {
      id: "agent",
      label: msg({ context: "model option name" })`Agent`,
      type: "select",
      choices: [
        { id: "build", label: msg({ context: "OpenCode agent name" })`Build`, isDefault: true },
        { id: "plan", label: msg({ context: "OpenCode agent name" })`Plan` },
      ],
    },
  ],
};

let nextKey = 0;

function newEditorKey(): string {
  nextKey += 1;

  return `k${nextKey}`;
}

/** A preset with its labels in the UI language, which is what the editor copies into a model. */
export function resolveDescriptorPreset(
  preset: DescriptorPreset<string | Msg>,
  resolve: M = mFallback,
): DescriptorPreset {
  const { choices, ...rest } = preset;

  const resolved = { ...rest, label: resolve(preset.label) };

  if (!choices) return resolved;

  return {
    ...resolved,
    choices: choices.map((choice) => ({ ...choice, label: resolve(choice.label) })),
  };
}

export function choiceFromPreset(choice: {
  id: string;
  label: string;
  isDefault?: boolean;
}): EditorChoice {
  return { key: newEditorKey(), id: choice.id, label: choice.label, isDefault: !!choice.isDefault };
}

export function descriptorFromPreset(preset: DescriptorPreset): EditorDescriptor {
  return {
    key: newEditorKey(),
    type: preset.type,
    id: preset.id,
    label: preset.label,
    choices: (preset.choices ?? []).map(choiceFromPreset),
  };
}

export function emptyEditorDescriptor(): EditorDescriptor {
  return { key: newEditorKey(), type: "select", id: "", label: "", choices: [] };
}

export function emptyEditorChoice(): EditorChoice {
  return { key: newEditorKey(), id: "", label: "", isDefault: false };
}

/** Custom entries lack runtime profiles for prompt-injected choices, so do not store them as ordinary
 * options. */
function descriptorToEditor(descriptor: ProviderOptionDescriptor): EditorDescriptor {
  const promptInjected = new Set(
    descriptor.type === "select" ? (descriptor.promptInjectedValues ?? []) : [],
  );

  const choices =
    descriptor.type === "select"
      ? descriptor.options.filter((option) => !promptInjected.has(option.id))
      : [];

  const defaultChoice =
    choices.find((option) => option.id === descriptor.currentValue) ??
    choices.find((option) => option.isDefault);

  const editor: Types.Mutable<EditorDescriptor> = {
    key: newEditorKey(),
    type: descriptor.type,
    id: descriptor.id,
    label: descriptor.label,
    choices: choices.map((option) =>
      option.description !== undefined
        ? {
            key: newEditorKey(),
            id: option.id,
            label: option.label,
            description: option.description,
            isDefault: option === defaultChoice,
          }
        : {
            key: newEditorKey(),
            id: option.id,
            label: option.label,
            isDefault: option === defaultChoice,
          },
    ),
  };

  if (descriptor.description !== undefined) editor.description = descriptor.description;

  if (descriptor.type === "boolean" && descriptor.currentValue !== undefined) {
    editor.currentBooleanValue = descriptor.currentValue;
  }

  return editor;
}

export function draftFromDefinition(entry: CustomModelDefinition): CustomModelDraft {
  return {
    slug: entry.slug,
    name: entry.name === entry.slug ? "" : entry.name,
    descriptors: (entry.capabilities?.optionDescriptors ?? []).map(descriptorToEditor),
  };
}

/** Claude context choices require runtime suffix mappings that custom entries do not carry. */
export function descriptorsFromCapabilities(
  capabilities: ModelCapabilities | null | undefined,
  driverKind: ProviderDriverKind | null,
): EditorDescriptor[] {
  return (capabilities?.optionDescriptors ?? [])
    .filter((descriptor) => driverKind !== "claudeAgent" || descriptor.id !== "contextWindow")
    .map(descriptorToEditor);
}

export function validateDraft(
  draft: CustomModelDraft,
  resolve: MessageResolver = m,
): string | null {
  const seenIds = new Set<string>();

  for (const [index, descriptor] of draft.descriptors.entries()) {
    const position = index + 1;
    const id = descriptor.id.trim();

    if (!id) return resolve(msg`Option ${{ position }} needs an id.`);

    if (seenIds.has(id)) return resolve(msg`Option ${{ position }}: id "${{ id }}" is used twice.`);
    seenIds.add(id);

    if (!descriptor.label.trim()) return resolve(msg`Option ${{ position }} needs a label.`);

    if (descriptor.type !== "select") continue;

    if (descriptor.choices.length === 0)
      return resolve(msg`Option ${{ position }} needs at least one choice.`);
    const seenChoices = new Set<string>();

    for (const choice of descriptor.choices) {
      const choiceId = choice.id.trim();

      if (!choiceId) return resolve(msg`Option ${{ position }} has a choice without a value.`);

      if (seenChoices.has(choiceId)) {
        return resolve(msg`Option ${{ position }}: choice "${{ choiceId }}" is used twice.`);
      }

      seenChoices.add(choiceId);
    }
  }

  return null;
}

export function definitionFromDraft(draft: CustomModelDraft): CustomModelDefinition {
  const descriptors: ProviderOptionDescriptor[] = draft.descriptors.map((descriptor) => {
    const id = descriptor.id.trim();
    const label = descriptor.label.trim();

    if (descriptor.type === "boolean") {
      const booleanDescriptor: Types.Mutable<BooleanProviderOptionDescriptor> = {
        id,
        label,
        type: "boolean",
      };

      if (descriptor.description !== undefined) {
        booleanDescriptor.description = descriptor.description;
      }

      if (descriptor.currentBooleanValue !== undefined) {
        booleanDescriptor.currentValue = descriptor.currentBooleanValue;
      }

      return booleanDescriptor;
    }

    const options = descriptor.choices.map((choice) => {
      const option: Types.Mutable<ProviderOptionChoice> = {
        id: choice.id.trim(),
        label: choice.label.trim() || choice.id.trim(),
      };

      if (choice.description !== undefined) option.description = choice.description;

      if (choice.isDefault) option.isDefault = true;

      return option;
    });

    const currentValue = options.find((option) => option.isDefault)?.id;

    const selectDescriptor: Types.Mutable<SelectProviderOptionDescriptor> = {
      id,
      label,
      type: "select",
      options,
    };

    if (descriptor.description !== undefined) selectDescriptor.description = descriptor.description;

    if (currentValue) selectDescriptor.currentValue = currentValue;

    return selectDescriptor;
  });

  const name = draft.name.trim();

  return {
    slug: draft.slug,
    name: name || draft.slug,
    capabilities:
      descriptors.length > 0 ? createModelCapabilities({ optionDescriptors: descriptors }) : null,
  };
}
