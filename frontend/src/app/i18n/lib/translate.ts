import { getSafeLocalStorage } from "../../ui/local-storage.ts";
import { BUNDLED_TRANSLATIONS, DEFAULT_LOCALE, SUPPORTED_LOCALES, isSupportedLocale, resolveNavigatorLocale } from "./registry.ts";
import type { Locale, TranslationMap } from "./types.ts";

type Subscriber = (locale: Locale) => void;
export { SUPPORTED_LOCALES, isSupportedLocale };

class I18nManager {
  private locale: Locale = DEFAULT_LOCALE;
  private translations: Partial<Record<Locale, TranslationMap>> = { ...BUNDLED_TRANSLATIONS };
  private subscribers: Set<Subscriber> = new Set();

  constructor() { this.locale = this.resolveInitialLocale(); }

  private readStoredLocale(): string | null {
    try { return getSafeLocalStorage()?.getItem("slide.i18n.locale") ?? null; } catch { return null; }
  }

  private persistLocale(locale: Locale) {
    try { getSafeLocalStorage()?.setItem("slide.i18n.locale", locale); } catch { /* ignore private/blocked storage */ }
  }

  private resolveInitialLocale(): Locale {
    const saved = this.readStoredLocale();
    if (isSupportedLocale(saved)) return saved;
    return resolveNavigatorLocale(typeof globalThis.navigator?.language === "string" ? globalThis.navigator.language : "");
  }

  public getLocale(): Locale { return this.locale; }

  public async setLocale(locale: Locale) {
    if (this.locale === locale || !this.translations[locale]) return;
    this.locale = locale;
    this.persistLocale(locale);
    this.subscribers.forEach((sub) => sub(this.locale));
  }

  public registerTranslation(locale: Locale, map: TranslationMap) { this.translations[locale] = map; }

  public subscribe(sub: Subscriber) {
    this.subscribers.add(sub);
    return () => this.subscribers.delete(sub);
  }

  public t(key: string, params?: Record<string, string>): string {
    let value: unknown = this.translations[this.locale] || this.translations[DEFAULT_LOCALE];
    for (const k of key.split(".")) {
      if (value && typeof value === "object") value = (value as Record<string, unknown>)[k];
      else { value = undefined; break; }
    }
    if (typeof value !== "string") return key;
    return params ? value.replace(/\{(\w+)\}/g, (_, k) => params[k] || `{${k}}`) : value;
  }
}

export const i18n = new I18nManager();
export const t = (key: string, params?: Record<string, string>) => i18n.t(key, params);
