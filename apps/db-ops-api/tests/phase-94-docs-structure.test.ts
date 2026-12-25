import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SLIDE_DIR = join(ROOT, 'docs', 'slide');

describe('94-01-01: docs/slide/ directory structure and file cleanup', () => {
  it('retains required docs/slide directories, files, and root AGENTS.md without CLAUDE.md', () => {
    expect(existsSync(SLIDE_DIR)).toBe(true);
    expect(existsSync(join(SLIDE_DIR, 'assets', 'screenshots', '.gitkeep'))).toBe(true);
    const files = readdirSync(SLIDE_DIR);
    expect(files.some(f => f === 'README.html' || f === 'README.md')).toBe(true);
    expect(files.some(f => f === 'PROJECT_STRUCTURE.html' || f === 'PROJECT_STRUCTURE.md')).toBe(true);
    for (const doc of ['ARCHITECTURE.html', 'OPERATIONS.html', 'USER-GUIDE.html']) {
      expect(existsSync(join(SLIDE_DIR, doc)), doc).toBe(true);
    }
    expect(existsSync(join(ROOT, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(ROOT, 'AGENTS.md'))).toBe(true);
  });

  it('keeps no unexpected doc entries outside docs/slide/ in docs/', () => {
    const entries = existsSync(join(ROOT, '.git'))
      ? execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', 'docs'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean).map(f => f.split('/')[1])
      : readdirSync(join(ROOT, 'docs'));
    const allowed = new Set(['slide', '.DS_Store', 'reference', 'superpowers']);
    expect([...new Set(entries)].filter(e => !allowed.has(e))).toEqual([]);
  });
});
