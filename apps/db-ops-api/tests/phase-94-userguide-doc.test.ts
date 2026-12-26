import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const GUIDE_PATH = join(ROOT, 'docs/slide/USER-GUIDE.html');
const REQUIRED_MODULES = ['资源概览', '数据库', 'SQL 工作台', '事件中心', 'AI 工作台', '对话', '报表中心', '审批中心', '用户与权限', '模型配置'];

describe('94-02-02: User guide documentation', () => {
  it('USER-GUIDE.html file exists and exceeds 5000 characters', () => {
    expect(existsSync(GUIDE_PATH)).toBe(true);
    expect(readFileSync(GUIDE_PATH, 'utf-8').length).toBeGreaterThan(5000);
  });

  describe('covers all required modules (10+)', () => {
    const content = readFileSync(GUIDE_PATH, 'utf-8');
    it.each(REQUIRED_MODULES)('contains "%s" module', module => expect(content).toContain(module));
  });

  it('has FAQ section and step-by-step instructions', () => {
    const content = readFileSync(GUIDE_PATH, 'utf-8');
    expect(content.includes('FAQ') || content.includes('常见问题')).toBe(true);
    expect(content.match(/<li>/g)?.length ?? 0).toBeGreaterThanOrEqual(10);
  });

  it('includes the published workflow illustration and current observation path', () => {
    const content = readFileSync(GUIDE_PATH, 'utf-8');
    expect(content).toContain('src="/docs/slide-console-workflow.svg"');
    expect(content).toContain('平台状态 → 平台观测');
    expect(content).not.toMatch(/截图待补充|仪表盘|SQL 控制台/);
    const workflow = readFileSync(join(ROOT, 'frontend/public/docs/slide-console-workflow.svg'), 'utf-8');
    expect(workflow).toContain('资源概览'); expect(workflow).not.toContain('仪表盘');
  });
});
