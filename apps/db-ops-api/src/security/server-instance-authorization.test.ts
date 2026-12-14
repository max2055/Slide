import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = readFileSync(resolve(import.meta.dirname, '../../server.ts'), 'utf8')
  + readFileSync(resolve(import.meta.dirname, '../cron/cron-routes.ts'), 'utf8')
  + readFileSync(resolve(import.meta.dirname, '../query-analysis-routes.ts'), 'utf8')
  + readFileSync(resolve(import.meta.dirname, '../instance-query-routes.ts'), 'utf8');

function routeBlocks(prefix: string): Array<{ method: string; path: string; block: string }> {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`fastify\\.(get|post|put|delete)\\('(${escaped}[^']*)'`, 'g');
  return [...source.matchAll(pattern)].map((match) => {
    const start = match.index!;
    const next = source.indexOf('\n  fastify.', start + 1);
    return { method: match[1], path: match[2], block: source.slice(start, next === -1 ? source.length : next) };
  });
}

describe('server instance authorization coverage', () => {
  // MAX-537: route extraction must not silently remove QAN/EXPLAIN coverage.
  it.each([['qan', 'instance:view'], ['explain', 'instance:query']])('keeps extracted %s authorization in the route scan', (endpoint, permission) => {
    expect(source).toContain('await registerQueryAnalysisRoutes(fastify, verifyToken)');
    const routes = routeBlocks(`/api/database/instances/:id/${endpoint}`);
    expect(routes).toHaveLength(1);
    expect(routes[0].block).toContain(`requirePermission('${permission}')`);
    expect(routes[0].block).toContain("requireInstanceAccess('read-only')");
  });

  it('requires instance scope on every explicit database instance route', () => {
    const routes = routeBlocks('/api/database/instances/:id');
    expect(routes.length).toBeGreaterThan(8);
    for (const route of routes) {
      expect(route.block, route.path).toContain('requireInstanceAccess(');
      expect(route.block, route.path).toContain('requirePermission(');
    }
  });

  it('guards on-demand instance reload behind permission and instance-access checks without native collection', () => {
    const [route] = routeBlocks('/api/database/instances/:id/reload');
    expect(route.block).toContain("requirePermission('instance:manage')");
    expect(route.block).toContain("requireInstanceAccess('read-write')");
    expect(route.block).toContain('probeInstanceOnDemand');
    expect(route.block).not.toContain('monitorCollector.collectInstanceNow');
  });

  it('protects SQL audit instance parameter routes and checks instance ownership on lookups', () => {
    const [route] = routeBlocks('/api/sql/audit/instance/:instanceId');
    expect(route?.block).toContain("requireInstanceAccess('read-only')");
    expect(source).toContain("hasInstanceAccess((request as any).user, instance_id, 'read-only')");
    expect(source).toContain("hasInstanceAccess((request as any).user, Number(result.instance_id), 'read-only')");
    expect(source).toContain("hasInstanceAccess((request as any).user, Number(analysis.instance_id), 'read-only')");
  });

  it('retires legacy V1 collector, alert-engine, baseline, alert-rule, and silence write routes (Invariant I11)', () => {
    for (const stubbed of [
      '/api/collector/start',
      '/api/collector/stop',
      '/api/alert-engine/evaluate',
      '/api/monitor/collect-capacity',
    ]) {
      const [route] = routeBlocks(stubbed);
      expect(route?.block, stubbed).toContain('SLIDE_MONITORING_CUTOVER');
      expect(route?.block, stubbed).toContain('requireUnrestrictedInstanceAccess()');
    }
    for (const removed of [
      '/api/baseline/compute',
      '/api/alerts/escalation/check',
      '/api/alert-rules',
      '/api/silence',
    ]) {
      expect(routeBlocks(removed), removed).toHaveLength(0);
    }
    expect(source).toContain('registerHertzBeatMetricRoutes(fastify, verifyToken');
    expect(source).toContain('registerHertzBeatEventRoutes(fastify, verifyToken');
  });

  it('scopes aggregate dashboards and report statistics', () => {
    expect(routeBlocks('/api/dashboard/ai-stats')[0]?.block).toContain('analysisAccessSql(');
    expect(routeBlocks('/api/reports/stats')[0]?.block).toContain('getReportAccessScope(');
    expect(readFileSync(resolve(import.meta.dirname, '../report-access.ts'), 'utf8')).toContain('getAccessibleInstanceIds(actor)');
  });

  it('requires log permission and rechecks instance scope before returning source availability', () => {
    const [route] = routeBlocks('/api/logs/availability');
    const probe = route.block.indexOf('databaseLogService.getAvailability(instanceId)');
    const initial = route.block.indexOf("hasInstanceAccess((request as any).user, instanceId, 'read-only')");
    const final = route.block.indexOf("hasInstanceAccess(actor, instanceId, 'read-only')");
    expect(route.block).toContain("requirePermission('log:view')");
    expect(route.block).toContain('Number.isSafeInteger(instanceId)');
    expect(initial).toBeGreaterThan(-1);
    expect(probe).toBeGreaterThan(initial);
    expect(final).toBeGreaterThan(probe);
    expect(route.block).toContain("hasPermission(new Set(actor.permissions), 'log:view')");
    expect(route.block).toContain("'private, no-store'");
  });

  it('bounds manual log analysis identifiers', () => {
    const [route] = routeBlocks('/api/logs/analyze');
    expect(route.block).toContain('logIds.length > 100');
    expect(route.block).toContain('Number.isSafeInteger(id)');
  });

  it('scopes maintenance windows to live resource authorization', () => {
    expect(source).toContain('await registerMaintenanceRoutes(fastify, verifyToken)');
    const maintenance = readFileSync(resolve(import.meta.dirname, '../maintenance-intervals.ts'), 'utf8');
    expect(maintenance).toContain('canReadResource(await live(),ref)');
    expect(maintenance).toContain('this.access(final,previous');
    expect(maintenance).toContain('this.access(final,next');
  });

  it('scopes approval lists, details, events, and single or batch review', () => {
    expect(routeBlocks('/api/approval/pending')[0]?.block).toContain('getAccessibleInstanceIds(');
    expect(routeBlocks('/api/approval/history')[0]?.block).toContain('getAccessibleInstanceIds(');
    expect(routeBlocks('/api/approval/batch-review')[0]?.block).toContain('requireApprovalAccess(');
    for (const route of routeBlocks('/api/approval/:id')) {
      expect(route.block, `${route.method} ${route.path}`).toContain('requireApprovalAccess(');
    }
  });

  it('scopes cron job lists and every ID-based operation to the target instance', () => {
    expect(routeBlocks('/api/cron/jobs')[0]?.block).toContain('getAccessibleInstanceIds(');
    for (const route of routeBlocks('/api/cron/jobs/:id')) {
      expect(route.block, `${route.method} ${route.path}`).toContain('requireCronJobAccess(');
    }
  });
});
