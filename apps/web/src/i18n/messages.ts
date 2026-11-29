import { decodeOptions, getReactI18nCache, gtFallback, type useMessages } from "gt-react";

import { DEFAULT_LOCALE } from "./locales";
import { Predicate } from "effect";

export type MessageResolver = ReturnType<typeof useMessages>;

let activeLocale = DEFAULT_LOCALE;

/** The runtime calls this once the locale's catalog is in GT's cache. */
export function setActiveLocale(locale: string): void {
  activeLocale = locale;
}

/** The UI language for Intl formatting outside React; components use GT's `useLocale()`. */
export function getActiveLocale(): string {
  return activeLocale;
}

function resolve(message: string, variables: Parameters<MessageResolver>[1] = {}): string {
  const decoded = decodeOptions(message);
  const options = Predicate.isString(decoded?.$_source) ? decoded : variables;
  const source = Predicate.isString(decoded?.$_source) ? decoded.$_source : message;

  // English never touches GT, so this also runs in unit tests where GT was never initialized.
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
 * (toasts, stores, announcements). Components use `useMessages()` so they re-render on a switch.
 */
// SAFETY: strings resolve and anything else passes through unchanged, which is what each MessageResolver overload promises.
export const m = ((message, variables) =>
  Predicate.isString(message) ? resolve(message, variables) : message) as MessageResolver;
