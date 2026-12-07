import { resolveLocaleSelection } from "@t3tools/client-runtime/locales";
import * as Predicate from "effect/Predicate";
import { initializeGT, m as gtM, setLocale, type M } from "gt-i18n";
import { useSyncExternalStore } from "react";

import gtConfig from "../../../mobile/gt.config.json" with { type: "json" };

export type MessageResolver = M;

export const DEFAULT_LOCALE = gtConfig.defaultLocale;
export const SUPPORTED_LOCALES: ReadonlyArray<string> = [DEFAULT_LOCALE, ...gtConfig.locales];

// apps/mobile's committed catalogs: apps/mobile's gt.config.json scans this app too, so one
// `vp run i18n:generate` there keeps both apps' keys. English is the source and loads nothing.
const CATALOGS = new Map<string, () => Promise<{ readonly default: unknown }>>([
  ["es", () => import("../../../mobile/src/i18n/translations/es.json", { with: { type: "json" } })],
  ["zh", () => import("../../../mobile/src/i18n/translations/zh.json", { with: { type: "json" } })],
  [
    "pt-BR",
    () => import("../../../mobile/src/i18n/translations/pt-BR.json", { with: { type: "json" } }),
  ],
  ["fr", () => import("../../../mobile/src/i18n/translations/fr.json", { with: { type: "json" } })],
  ["de", () => import("../../../mobile/src/i18n/translations/de.json", { with: { type: "json" } })],
  ["ja", () => import("../../../mobile/src/i18n/translations/ja.json", { with: { type: "json" } })],
  ["ko", () => import("../../../mobile/src/i18n/translations/ko.json", { with: { type: "json" } })],
  ["pl", () => import("../../../mobile/src/i18n/translations/pl.json", { with: { type: "json" } })],
  ["ru", () => import("../../../mobile/src/i18n/translations/ru.json", { with: { type: "json" } })],
  ["sv", () => import("../../../mobile/src/i18n/translations/sv.json", { with: { type: "json" } })],
]);

let gtInitPromise: Promise<void> | undefined;

// Defer GT setup until Intl.Locale / Intl.PluralRules polyfills are installed before
// initializeGT() canonicalizes locales.
export function ensureGTInitialized(): Promise<void> {
  if (gtInitPromise !== undefined) return gtInitPromise;
  gtInitPromise = initializeGT({
    defaultLocale: DEFAULT_LOCALE,
    locales: [...SUPPORTED_LOCALES],
    loadTranslations: async (locale) => {
      const load = CATALOGS.get(locale);

      return load ? (await load()).default : {};
    },
  }).catch((error) => {
    gtInitPromise = undefined;
    throw error;
  });

  return gtInitPromise;
}

const listeners = new Set<() => void>();
let activeLocale = DEFAULT_LOCALE;
let formattingLocale = DEFAULT_LOCALE;
let requestedGeneration = 0;

// Hermes is slow to re-hash plain `msg("...")` strings during 120fps scrolling. In English a plain
// string is already the output; in other locales cache each plain string per active locale.
function makeResolver(locale: string): MessageResolver {
  if (locale === DEFAULT_LOCALE) {
    // SAFETY: this resolver returns null, undefined and plain strings unchanged and hands every
    // other message to gtM with the same values, so it keeps gtM's contract, which M describes
    // as overloads that one implementation signature cannot express.
    return ((message, values) => {
      if (message == null || Predicate.isString(message)) return message;
      void ensureGTInitialized();

      return gtM(message, values);
    }) as MessageResolver;
  }

  const plainCache = new Map<string, string>();

  // SAFETY: this resolver returns null and undefined unchanged and resolves plain strings and
  // every other message through gtM with the same values (only caching the plain-string result),
  // so it keeps gtM's contract, which M describes as overloads that one implementation cannot
  // express.
  return ((message, values) => {
    if (message == null) return message;
    void ensureGTInitialized();

    if (Predicate.isString(message)) {
      const cached = plainCache.get(message);

      if (cached !== undefined) return cached;
      const resolved = gtM(message, values);
      plainCache.set(message, resolved);

      return resolved;
    }

    return gtM(message, values);
  }) as MessageResolver;
}

let activeResolver = makeResolver(DEFAULT_LOCALE);

/**
 * Resolves a `msg()` message in the current UI language, at call time. For code outside React
 * (alerts, stores, notifications). Components use `useMessages()` so they re-render on a switch.
 */
// SAFETY: this forwards its arguments unchanged to the active resolver, which is a MessageResolver,
// so it has the same contract as M; one implementation signature cannot express M's overloads.
export const m: MessageResolver = ((message, values) =>
  activeResolver(message, values)) as MessageResolver;

const subscribe = (listener: () => void) => {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
};

/** `m` for render: the component re-renders, with a new resolver, when the language changes. */
export function useMessages(): MessageResolver {
  return useSyncExternalStore(subscribe, () => activeResolver);
}

/** The catalog locale in use, such as "de". */
export function useLocale(): string {
  useSyncExternalStore(subscribe, () => activeResolver);

  return activeLocale;
}

/** The device tag the chosen language matched (such as "de-AT"), for dates and numbers. */
export function useFormattingLocale(): string {
  useSyncExternalStore(subscribe, () => activeResolver);

  return formattingLocale;
}

/** Non-hook snapshot of the active formatting locale for async helpers and stores. */
export function currentFormattingLocale(): string {
  return formattingLocale;
}

/** Activates the saved `language` setting; "system" follows `systemLocales`, the device's order. */
export async function applyLanguage(
  language: string,
  systemLocales: ReadonlyArray<string>,
): Promise<void> {
  const selection = resolveLocaleSelection(
    language,
    systemLocales,
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
  );

  const generation = ++requestedGeneration;
  await ensureGTInitialized();
  await setLocale(selection.catalogLocale);

  // A later call may have asked for another language while this catalog loaded.
  if (generation !== requestedGeneration) return;

  if (selection.catalogLocale === activeLocale && selection.formattingLocale === formattingLocale) {
    return;
  }

  activeLocale = selection.catalogLocale;
  formattingLocale = selection.formattingLocale;
  activeResolver = makeResolver(selection.catalogLocale);

  for (const listener of listeners) listener();
}
