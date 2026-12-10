import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = readFileSync(resolve(import.meta.dirname, '../../server.ts'), 'utf8')
  + readFileSync(resolve(import.meta.dirname, '../cron/cron-routes.ts'), 'utf8')
  + readFileSync(resolve(import.meta.dirname, '../query-analysis-routes.ts'), 'utf8')
  + readFileSync(resolve(import.meta.dirname, '../instance-query-routes.ts'), 'utf8');
const eventReads = readFileSync(resolve(import.meta.dirname, '../alert-event-access.ts'), 'utf8');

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
    expect(routes.length).toBeGreaterThan(10);
    for (const route of routes) {
      expect(route.block, route.path).toContain('requireInstanceAccess(');
      expect(route.block, route.path).toContain('requirePermission(');
    }
  });

  it('activates a reloaded instance and reports configuration state for the unique scheduler', () => {
    const [route] = routeBlocks('/api/database/instances/:id/reload');
    const activeAt = route.block.indexOf('instanceDatabaseService.markInstanceActive(Number(id))');
    const statusAt = route.block.indexOf('metricConfigurationService.status(');

    expect(activeAt).toBeGreaterThan(-1);
    expect(statusAt).toBeGreaterThan(activeAt);
    expect(route.block).not.toContain('monitorCollector.collectInstanceNow');
    expect(route.block).toContain('configuration: await metricConfigurationService.status');
  });

  it('protects alternate instance parameter routes', () => {
    for (const path of [
      '/api/metrics/:instanceId',
      '/api/baseline/:instanceId/:metricName',
      '/api/sql/audit/instance/:instanceId',
    ]) {
      const [route] = routeBlocks(path);
      expect(route?.block, path).toContain("requireInstanceAccess('read-only')");
    }
  });

  it('checks instance ownership for SQL audit bodies and record lookups', () => {
    expect(source).toContain("hasInstanceAccess((request as any).user, instance_id, 'read-only')");
    expect(source).toContain("hasInstanceAccess((request as any).user, Number(result.instance_id), 'read-only')");
    expect(source).toContain("hasInstanceAccess((request as any).user, Number(analysis.instance_id), 'read-only')");
  });

  it('requires collector management permission and rate limits global capacity collection', () => {
    const [route] = routeBlocks('/api/monitor/collect-capacity');
    expect(route.block).toContain('rateLimit: expensiveOperationRateLimitConfig');
    expect(route.block).toContain("requirePermission('collector:manage')");
    expect(route.block).toContain('requireUnrestrictedInstanceAccess()');
  });

  it('requires unrestricted instance authority for global side-effect operations', () => {
    for (const path of [
      '/api/collector/start',
      '/api/collector/stop',
      '/api/alert-engine/evaluate',
      '/api/baseline/compute',
      '/api/alerts/escalation/check',
      '/api/alerts/aggregate',
    ]) {
      expect(routeBlocks(path)[0]?.block, path).toContain('requireUnrestrictedInstanceAccess()');
    }
  });

  it('scopes aggregate dashboards, report statistics, alerts, and alert events', () => {
    expect(routeBlocks('/api/dashboard/capacity-trend')[0]?.block).toContain('getAccessibleInstanceIds(');
    expect(routeBlocks('/api/dashboard/ai-stats')[0]?.block).toContain('analysisAccessSql(');
    expect(routeBlocks('/api/reports/stats')[0]?.block).toContain('getReportAccessScope(');
    expect(readFileSync(resolve(import.meta.dirname, '../report-access.ts'), 'utf8')).toContain('getAccessibleInstanceIds(actor)');
    expect(source).toContain('await registerAlertListRoute(fastify,verifyToken)');
    expect(readFileSync(resolve(import.meta.dirname, '../alert-list-route.ts'), 'utf8')).toContain('getAccessibleInstanceIds(');
    // MAX-240 integration: MAX-239 moved scoped reads into the shared registrar.
    expect(source).toContain('await registerEventReadRoutes(fastify,verifyToken)');
    const eventReads = readFileSync(resolve(import.meta.dirname, '../alert-event-access.ts'), 'utf8');
    expect(eventReads).toContain('allowed_instance_ids: getAccessibleInstanceIds(actor)');
    expect(eventReads).toContain('canReadResource(actor, RefSchema.parse(');
    expect(routeBlocks('/api/alerts/events').find(r => r.method === 'post' && r.path === '/api/alerts/events')?.block).toContain("hasInstanceAccess((request as any).user, instanceId, 'read-write')");
    expect(eventReads).toContain("for (const path of ['', '/stats', '/mttr', '/search', '/:id', '/:id/logs'])");
    expect(eventReads).toContain('allowed_event_ids: ids');
    expect(eventReads).toContain('await scope(actor)');
    expect(eventReads).toContain("await requireEventAccess(req, reply, Number(req.params.id), 'read-only', { identityOnly: isLogs })");

  });

  it('checks instance ownership before reading or mutating alert event records', () => {
    for (const route of routeBlocks('/api/alerts/events/:id')) {
      expect(route.block, `${route.method} ${route.path}`).toContain('requireAlertEventAccess(');
    }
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

  it('scopes maintenance windows and silence records, including ID-based mutations', () => {
    expect(source).toContain('await registerMaintenanceRoutes(fastify, verifyToken)');
    const maintenance = readFileSync(resolve(import.meta.dirname, '../maintenance-intervals.ts'), 'utf8');
    expect(maintenance).toContain('canReadResource(await live(),ref)');
    expect(maintenance).toContain('this.access(final,previous');
    expect(maintenance).toContain('this.access(final,next');
    expect(routeBlocks('/api/silence')[0]?.block).toContain('getAccessibleInstanceIds(');
    expect(routeBlocks('/api/silence/:id')[0]?.block).toContain('getSilenceInstanceId(');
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

  it('validates alert rule instance sets and protects ID-based mutations', () => {
    expect(routeBlocks('/api/alert-rules')[0]?.block).toContain('filterAlertRulesForActor(');
    expect(routeBlocks('/api/alert-rules')[1]?.block).toContain('validateAlertRuleInstanceIds(');
    for (const route of routeBlocks('/api/alert-rules/:id')) {
      expect(route.block, `${route.method} ${route.path}`).toContain('requireAlertRuleAccess(');
    }
  });
});
