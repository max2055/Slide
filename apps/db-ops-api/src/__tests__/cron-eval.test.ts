import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const dir = resolve(fileURLToPath(import.meta.url), '../..');
const read = (rel: string) => readFileSync(resolve(dir, rel), 'utf-8');

describe('cron-eval: structure and safety checks', () => {
  it('verifies completion tool schema, handler removal, manager wiring, types, and job service queries', () => {
    const tool = read('cron/cron-completion-tool.ts');
    expect(tool).toContain("enum: ['success', 'failure', 'partial']");
    expect(tool).toContain('required:');
    expect(tool).toContain('details');
    expect(tool).toContain('toolCatalog.register');

    expect(existsSync(resolve(dir, 'cron/cron-job-handlers.ts'))).toBe(false);

    const manager = read('cron/cron-manager.ts');
    expect(manager).not.toContain('getHandler');
    expect(manager).not.toContain('handlerNames');
    expect(manager).toContain('CronExecutor');
    expect(manager).toContain('task_description');

    expect(read('../server.ts')).not.toContain('cron-job-handlers');

    const types = read('cron/types.ts');
    expect(types).toContain('task_description: string');
    expect(types).not.toContain('export type HandlerName');
    expect(types).toContain('tools_used');
    expect(types).toContain('tool_events');

    const service = read('cron/cron-job-service.ts');
    expect(service).toContain('createJob');
    expect(service).toContain('deleteJob');
    expect(service).toContain('task_description');
    expect(service).toContain('handler_key');
    expect(service.match(/SELECT[\s\S]*?\bhandler\b(?!_key)[\s\S]*?FROM/g)).toBeNull();
  });
});
