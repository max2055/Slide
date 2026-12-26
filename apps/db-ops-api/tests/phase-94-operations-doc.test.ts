import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';

const OPS_PATH = join(fileURLToPath(new URL('../../../', import.meta.url)), 'docs/slide/OPERATIONS.html');

describe('94-02-01: Operations documentation', () => {
  it('OPERATIONS.html file exists and exceeds 3000 characters', () => {
    expect(existsSync(OPS_PATH)).toBe(true);
    expect(readFileSync(OPS_PATH, 'utf-8').length).toBeGreaterThan(3000);
  });

  it('contains 系统概览 section', () => {
    expect(readFileSync(OPS_PATH, 'utf-8')).toMatch(/系统概览|系统组件/);
  });

  it.each(['部署架构', '配置项', '启动流程', 'Gateway', '启停命令', '健康检查', '故障排查', 'DB_HOST'])(
    'contains %s',
    token => expect(readFileSync(OPS_PATH, 'utf-8')).toContain(token),
  );
});
