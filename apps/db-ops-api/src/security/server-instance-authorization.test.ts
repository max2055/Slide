import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = ['../../server.ts', '../cron/cron-routes.ts', '../query-analysis-routes.ts', '../instance-query-routes.ts']
  .map(p => readFileSync(resolve(import.meta.dirname, p), 'utf8')).join('');

function routeBlocks(prefix: string) {
  const pattern = new RegExp(`fastify\\.(get|post|put|delete)\\('(${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^']*)'`, 'g');
  return [...source.matchAll(pattern)].map(m => {
    const start = m.index!, next = source.indexOf('\n  fastify.', start + 1);
    return { method: m[1], path: m[2], block: source.slice(start, next === -1 ? source.length : next) };
  });
}

describe('server instance authorization coverage', () => {
  it.each([['qan', 'instance:view'], ['explain', 'instance:query']])('keeps extracted %s authorization in the route scan', (endpoint, permission) => {
    expect(source).toContain('await registerQueryAnalysisRoutes(fastify, verifyToken)');
    const routes = routeBlocks(`/api/database/instances/:id/${endpoint}`);
    expect(routes).toHaveLength(1);
    expect(routes[0].block).toContain(`requirePermission('${permission}')`);
    expect(routes[0].block).toContain("requireInstanceAccess('read-only')");
  });

  it('guards database instance routes, reload, and removes legacy SQL/log/monitoring routes', () => {
    const routes = routeBlocks('/api/database/instances/:id');
    expect(routes.length).toBeGreaterThan(8);
    for (const r of routes) { expect(r.block, r.path).toContain('requireInstanceAccess('); expect(r.block, r.path).toContain('requirePermission('); }

    const [reload] = routeBlocks('/api/database/instances/:id/reload');
    expect(reload.block).toContain("requirePermission('instance:manage')");
    expect(reload.block).toContain("requireInstanceAccess('read-write')");
    expect(reload.block).toContain('probeInstanceOnDemand');
    expect(reload.block).not.toContain('monitorCollector.collectInstanceNow');

    for (const stubbed of ['/api/collector/start', '/api/collector/stop', '/api/alert-engine/evaluate', '/api/monitor/collect-capacity']) {
      const [r] = routeBlocks(stubbed);
      expect(r?.block, stubbed).toContain('SLIDE_MONITORING_CUTOVER');
      expect(r?.block, stubbed).toContain('requireUnrestrictedInstanceAccess()');
    }
    for (const removed of ['/api/sql/audit', '/api/baseline/compute', '/api/alerts/escalation/check', '/api/alert-rules', '/api/silence', '/api/logs/analyze', '/api/logs/analysis']) {
      expect(routeBlocks(removed), removed).toHaveLength(0);
    }
    expect(source).toContain('registerHertzBeatMetricRoutes(fastify, verifyToken');
    expect(source).toContain('registerHertzBeatEventRoutes(fastify, verifyToken');
  });

  it('scopes dashboards, reports, log availability, approvals, and cron operations', () => {
    expect(routeBlocks('/api/dashboard/ai-stats')[0]?.block).toContain('canReadResource(');
    expect(routeBlocks('/api/reports/stats')[0]?.block).toContain('getReportAccessScope(');
    expect(readFileSync(resolve(import.meta.dirname, '../report-access.ts'), 'utf8')).toContain('getAccessibleInstanceIds(actor)');

    const [logs] = routeBlocks('/api/logs/availability');
    const probe = logs.block.indexOf('databaseLogService.getAvailability(instanceId)');
    const initial = logs.block.indexOf("hasInstanceAccess((request as any).user, instanceId, 'read-only')");
    const final = logs.block.indexOf("hasInstanceAccess(actor, instanceId, 'read-only')");
    expect(logs.block).toContain("requirePermission('log:view')"); expect(logs.block).toContain('Number.isSafeInteger(instanceId)');
    expect(initial).toBeGreaterThan(-1); expect(probe).toBeGreaterThan(initial); expect(final).toBeGreaterThan(probe);
    expect(logs.block).toContain("hasPermission(new Set(actor.permissions), 'log:view')"); expect(logs.block).toContain("'private, no-store'");

    expect(routeBlocks('/api/approval/pending')[0]?.block).toContain('getAccessibleInstanceIds(');
    expect(routeBlocks('/api/approval/history')[0]?.block).toContain('getAccessibleInstanceIds(');
    expect(routeBlocks('/api/approval/batch-review')[0]?.block).toContain('requireApprovalAccess(');
    for (const r of routeBlocks('/api/approval/:id')) expect(r.block, `${r.method} ${r.path}`).toContain('requireApprovalAccess(');
    expect(routeBlocks('/api/cron/jobs')[0]?.block).toContain('getAccessibleInstanceIds(');
    for (const r of routeBlocks('/api/cron/jobs/:id')) expect(r.block, `${r.method} ${r.path}`).toContain('requireCronJobAccess(');
  });
});
