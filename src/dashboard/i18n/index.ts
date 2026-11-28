/**
 * Dashboard translations.
 *
 * The language is module state, set by the dashboard each time its configuration changes.
 * `t` returns plain text: JSX escapes it, string templates must escape it themselves.
 */

import { DEFAULT_UI_LANGUAGE, isUiLanguage, type UiLanguage } from '../../config.js';
import { en } from './en.js';
import { fr } from './fr.js';

export type { UiLanguage };
export type TranslationKey = keyof typeof en;

const dictionaries: Record<UiLanguage, Record<TranslationKey, string>> = { en, fr };

const LOCALES: Record<UiLanguage, string> = { en: 'en-US', fr: 'fr-FR' };

let language: UiLanguage = DEFAULT_UI_LANGUAGE;

/** Unset: the default language. Unknown (an unchecked value): English, as the config load does. */
export function setUiLanguage(next: UiLanguage | undefined): void {
  if (next === undefined) language = DEFAULT_UI_LANGUAGE;
  else language = isUiLanguage(next) ? next : 'en';
}

export function getUiLanguage(): UiLanguage {
  return language;
}

/** Locale used to format dates and times. */
export function uiLocale(): string {
  return LOCALES[language];
}

export function dictionary(): Record<TranslationKey, string> {
  return dictionaries[language];
}

/** Translate a key, replacing each `{name}` with the parameter of that name. */
export function t(key: TranslationKey, params: Record<string, string | number> = {}): string {
  return dictionary()[key].replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match
  );
}
