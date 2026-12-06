import { initializeGT } from "gt-react";

import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

/** Generated translation files map each message hash to its translated string. */
type TranslationMessages = Readonly<Record<string, string>>;

// English is the source text, so it never loads a chunk.
async function loadTranslations(locale: string): Promise<TranslationMessages> {
  if (locale === DEFAULT_LOCALE) return {};
  const module: { default: TranslationMessages } = await import(`./translations/${locale}.json`);

  return module.default;
}

/** Sets up GT's singletons. `<I18nProvider>` names the locale and GT loads its catalog. */
export function initializeI18n(): void {
  initializeGT({
    defaultLocale: DEFAULT_LOCALE,
    locales: [...SUPPORTED_LOCALES],
    loadTranslations,
  });
}
