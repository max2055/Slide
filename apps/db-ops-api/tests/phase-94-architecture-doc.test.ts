import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';

const ARCH_PATH = join(fileURLToPath(new URL('../../../', import.meta.url)), 'docs/slide/ARCHITECTURE.html');

describe('94-01-02: Architecture documentation', () => {
  it('ARCHITECTURE.html file exists, meets size, and contains mermaid diagrams', () => {
    expect(existsSync(ARCH_PATH)).toBe(true);
    const content = readFileSync(ARCH_PATH, 'utf-8');
    expect(content.length).toBeGreaterThanOrEqual(2000);
    expect(content.match(/class="mermaid"/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(content).toMatch(/flowchart\s+(TB|LR|BT|RL)/);
    expect(content).toContain('sequenceDiagram');
    expect(content).toMatch(/技术栈总览|技术栈/);
  });

  it.each(['系统架构图', '模块职责', '核心数据流', '外部依赖'])(
    'contains %s section',
    section => expect(readFileSync(ARCH_PATH, 'utf-8')).toContain(section),
  );
});
