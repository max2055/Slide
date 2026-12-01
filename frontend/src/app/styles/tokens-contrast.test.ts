import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

function hexLuminance(hex: string): number {
  const [r, g, b] = hex.slice(1).match(/../g)!.map((part) => {
    const channel = parseInt(part, 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = hexLuminance(fg);
  const l2 = hexLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function readToken(css: string, name: string): string {
  const match = css.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`));
  if (!match) throw new Error(`Missing token ${name}`);
  return match[1];
}

describe('light-theme design token contrast (2026-11-29 audit P2)', () => {
  it('keeps --muted >= 4.5:1 across card, bg, bg-content, and bg-hover surfaces while remaining distinct from --accent', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/app/styles/tokens.css'), 'utf8');
    const muted = readToken(css, '--muted');
    const bg = readToken(css, '--bg');
    const bgContent = readToken(css, '--bg-content');
    const bgHover = readToken(css, '--bg-hover');
    const card = readToken(css, '--card');
    const accent = readToken(css, '--accent');

    expect(contrastRatio(muted, card)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(muted, bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(muted, bgContent)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(muted, bgHover)).toBeGreaterThanOrEqual(4.5);
    expect(muted.toLowerCase()).not.toBe(accent.toLowerCase());
  });
});
