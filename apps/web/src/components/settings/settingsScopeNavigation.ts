import type { SearchMiddleware } from "@tanstack/react-router";

import {
  validateSettingsScopeSearch,
  type SettingsScopeSearch,
  type SettingsScopeUrlSearch,
} from "./settingsScope";
import { Predicate } from "effect";

interface SettingsRouteUrlSearch extends SettingsScopeUrlSearch {
  readonly environmentId?: unknown;
}

export function validateSettingsRouteSearch(raw: SettingsRouteUrlSearch) {
  const scope = validateSettingsScopeSearch(raw);

  if (
    Predicate.isString(raw.environmentId) &&
    raw.environmentId.trim().length > 0 &&
    scope.machine === undefined &&
    scope.project === undefined
  ) {
    return { ...scope, machine: raw.environmentId };
  }

  return scope;
}

const SCOPE_KEYS = [
  "project",
  "machine",
  "checkout",
] as const satisfies readonly (keyof SettingsScopeSearch)[];

const TARGET_INPUT_KEYS = [...SCOPE_KEYS, "environmentId"];

export const retainSettingsScope: SearchMiddleware<SettingsScopeSearch> = ({ search, next }) => {
  const result = next(search);

  if (TARGET_INPUT_KEYS.some((key) => Object.hasOwn(result, key))) return result;

  const previousScope = Object.fromEntries(
    SCOPE_KEYS.flatMap((key) => (search[key] !== undefined ? [[key, search[key]]] : [])),
  );

  return { ...previousScope, ...result };
};
