import type { Locale, TranslationMap } from "./types.ts";
import { zh_CN } from "../locales/zh-CN.ts";

export const DEFAULT_LOCALE: Locale = "zh-CN";

export const BUNDLED_TRANSLATIONS: Partial<Record<Locale, TranslationMap>> = {
  "zh-CN": zh_CN,
};

export const SUPPORTED_LOCALES: ReadonlyArray<Locale> = [DEFAULT_LOCALE];

export function isSupportedLocale(value: string | null | undefined): value is Locale {
  return value !== null && value !== undefined && SUPPORTED_LOCALES.includes(value as Locale);
}

export function resolveNavigatorLocale(_navLang: string): Locale {
  return DEFAULT_LOCALE;
}
