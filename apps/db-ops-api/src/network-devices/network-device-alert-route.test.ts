import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const serverSource = readFileSync(resolve(import.meta.dirname, '../../server.ts'), 'utf8');

function routeBlock(prefix: string): string {
  const start = serverSource.indexOf(prefix);
  if (start < 0) return '';
  const next = serverSource.indexOf('\n  fastify.', start + prefix.length);
  return serverSource.slice(start, next < 0 ? serverSource.length : next);
}

describe('local alert rule write retirement contract', () => {
  it('enforces instance scope validation and returns SLIDE_MONITORING_CUTOVER without persisting local rules', () => {
    const block = routeBlock("fastify.post('/api/alert-rules'");
    expect(block).toContain('validateAlertRuleInstanceIds(');
    expect(block).toContain('SLIDE_MONITORING_CUTOVER');
    expect(block).not.toContain('alertDatabaseService.createAlertRule(');
  });
});
