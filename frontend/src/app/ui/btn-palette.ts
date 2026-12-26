import { DEFAULT_ACCENT_COLOR } from "./accent-color.ts";

export interface ButtonPalette {
  primaryBg: string; primaryColor: string; primaryBorder: string;
  secondaryBg: string; secondaryColor: string; secondaryBorder: string;
  ghostColor: string; ghostHoverColor: string; ghostHoverBg: string;
  dangerBg: string; dangerColor: string; dangerBorder: string;
}

export const DEFAULT_PALETTE: ButtonPalette = {
  primaryBg: DEFAULT_ACCENT_COLOR, primaryColor: "#ffffff", primaryBorder: DEFAULT_ACCENT_COLOR,
  secondaryBg: "#f1f3f5", secondaryColor: "#3c3c43", secondaryBorder: "#e5e5ea",
  ghostColor: "#3c3c43", ghostHoverColor: "#265f99", ghostHoverBg: "#eceef0",
  dangerBg: "#b91c1c", dangerColor: "#ffffff", dangerBorder: "#b91c1c",
};

const TOKEN_MAP: Record<keyof ButtonPalette, string> = {
  primaryBg: "--btn-primary-bg", primaryColor: "--btn-primary-color", primaryBorder: "--btn-primary-border",
  secondaryBg: "--btn-secondary-bg", secondaryColor: "--btn-secondary-color", secondaryBorder: "--btn-secondary-border",
  ghostColor: "--btn-ghost-color", ghostHoverColor: "--btn-ghost-hover-color", ghostHoverBg: "--btn-ghost-hover-bg",
  dangerBg: "--btn-danger-bg", dangerColor: "--btn-danger-color", dangerBorder: "--btn-danger-border",
};

export function applyButtonPalette(palette: Partial<ButtonPalette>, replace = false) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  for (const [key, cssVar] of Object.entries(TOKEN_MAP)) {
    const value = palette[key as keyof ButtonPalette];
    if (value !== undefined) root.style.setProperty(cssVar, value);
    else if (replace) root.style.removeProperty(cssVar);
  }
}

export function primaryFill(accent: string): string {
  if (!/^#[0-9a-f]{6}$/i.test(accent)) return DEFAULT_PALETTE.primaryBg;
  const rgb = [1, 3, 5].map((start) => parseInt(accent.slice(start, start + 2), 16));
  for (let step = 0; step <= 100; step++) {
    const channels = rgb.map((c) => Math.round(c * (1 - step / 100)));
    const linear = channels.map((c) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
    if (1.05 / (0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2] + 0.05) >= 4.6) {
      return '#' + channels.map((c) => c.toString(16).padStart(2, '0')).join('');
    }
  }
  return DEFAULT_PALETTE.primaryBg;
}
