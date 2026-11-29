import { decodeOptions, getReactI18nCache, gtFallback, type useMessages } from "gt-react-native";

import { DEFAULT_LOCALE } from "./locales";
import { Predicate } from "effect";

export type MessageResolver = ReturnType<typeof useMessages>;

let activeLocale = DEFAULT_LOCALE;

/** I18nProvider calls this once the locale's catalog is in GT's cache. */
export function setActiveLocale(locale: string): void {
  activeLocale = locale;
}

function resolve(message: string, variables: Parameters<MessageResolver>[1] = {}): string {
  const decoded = decodeOptions(message);
  const options = Predicate.isString(decoded?.$_source) ? decoded : variables;
  const source = Predicate.isString(decoded?.$_source) ? decoded.$_source : message;

  const target =
    activeLocale === DEFAULT_LOCALE
      ? undefined
      : getReactI18nCache().lookupTranslation(activeLocale, source, { ...options, $format: "ICU" });

  // Untranslated text is English, so it takes English plural rules.
  return Predicate.isString(target)
    ? gtFallback(target, { ...options, $locale: activeLocale, $_fallback: source })
    : gtFallback(source, { ...options, $locale: DEFAULT_LOCALE });
}

/**
 * Resolves a `msg()` string in the current UI language, at call time. For code outside React
 * (alerts, stores, notifications). Components use `useMessages()` so they re-render on a switch.
 */
// SAFETY: strings resolve to their translation and anything else passes through unchanged,
// which is the contract of the resolver `useMessages()` returns.
export const m = ((message, variables) =>
  Predicate.isString(message) ? resolve(message, variables) : message) as MessageResolver;

/**
 * Keeps `msg()` text unresolved, for helpers whose result is cached past a language switch.
 * Only for helpers that pass a whole `msg()` string; display sites resolve the result.
 */
// SAFETY: every result is the `msg()` string it was given, still a string the resolver may return.
export const keepMarked = ((message: string) => message) as MessageResolver;
