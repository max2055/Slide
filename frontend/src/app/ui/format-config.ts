import type { UiSettings } from "./storage.ts";
import { i18n } from "../i18n/index.ts";

let _cachedSettings: Partial<UiSettings> = {};
export function setFormatSettings(settings: Partial<UiSettings>) { _cachedSettings = settings; }

const getLocale = (): string => _cachedSettings.locale || i18n.getLocale();
const getTimezone = (): string | undefined => _cachedSettings.timezone || undefined;
const getDateFormat = (): "relative" | "absolute" => _cachedSettings.dateFormat || "absolute";

export function formatDate(date: Date | string | number | null | undefined): string {
  if (date == null) return "—";
  const d = typeof date === "object" ? date : new Date(date);
  if (isNaN(d.getTime())) return "—";
  if (getDateFormat() === "relative") return formatRelativeTime(d);
  const locale = getLocale();
  try { return d.toLocaleString(locale, { timeZone: getTimezone() }); } catch { return d.toLocaleString(locale); }
}

export function formatNumber(n: number | null | undefined): string {
  if (n == null) return "—";
  try { return n.toLocaleString(getLocale()); } catch { return String(n); }
}

export function formatRelativeTime(date: Date | string | number): string {
  const d = typeof date === "object" ? date : new Date(date);
  const minutes = Math.trunc((d.getTime() - Date.now()) / 60_000);
  const hours = Math.trunc(minutes / 60);
  const days = Math.trunc(hours / 24);
  const relative = new Intl.RelativeTimeFormat(getLocale(), { numeric: "auto" });
  if (Math.abs(minutes) < 1) return relative.format(0, "second");
  if (Math.abs(minutes) < 60) return relative.format(minutes, "minute");
  if (Math.abs(hours) < 24) return relative.format(hours, "hour");
  if (Math.abs(days) < 7) return relative.format(days, "day");
  try { return d.toLocaleDateString(getLocale(), { timeZone: getTimezone() }); } catch { return d.toLocaleDateString(getLocale()); }
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60000)}m ${Math.floor((ms % 60000) / 1000)}s`;
}

export const formatPercent = (value: number, decimals = 1): string => `${(value * 100).toFixed(decimals)}%`;
