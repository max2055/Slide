import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dbConnection } from '../../db-connection.js';
import { createConfigurationRegistry } from '../config/registry.js';
import { emptyDraftAggregate, packageReleaseRef, type TemplateVersion } from './model.js';
import { MySqlTemplateRepository } from './mysql-repository.js';
import { registerMetricTemplateRoutes } from './routes.js';

describe('GET /api/metrics/templates pagination & resource_type filtering', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it('paginates 30 matching server templates interspersed with non-matching types without dropping records', async () => {
    const registry = createConfigurationRegistry();
    const releases = registry.list();
    const serverPkg = releases.find(r => r.package.resource_type === 'server')!;
    const instancePkg = releases.find(r => r.package.resource_type === 'instance')!;
    const netPkg = releases.find(r => r.package.resource_type === 'network_device')!;
    const releaseRef = (r: typeof serverPkg) => `${r.package.id}@${r.package.version}#${r.package.digest}`;

    const serverRef = releaseRef(serverPkg);
    const instanceRef = releaseRef(instancePkg);
    const netRef = releaseRef(netPkg);

    // 30 server templates interspersed with 15 instance and 15 network_device templates (60 total).
    const allRows: Array<{
      template_id: string;
      name: string;
      status: string;
      current_published_version: number;
      revision: number;
      composition: Array<{ release: string; items: string[] }>;
    }> = [];
    for (let i = 1; i <= 30; i++) {
      const idx = String(i).padStart(3, '0');
      allRows.push({
        template_id: `tpl-${idx}-a-server`,
        name: `Audit Server ${idx}`,
        status: 'active',
        current_published_version: 1,
        revision: 1,
        composition: [{ release: serverRef, items: ['item1'] }],
      });
      if (i % 2 === 1) {
        allRows.push({
          template_id: `tpl-${idx}-b-instance`,
          name: `Audit DB ${idx}`,
          status: 'active',
          current_published_version: 1,
          revision: 1,
          composition: [{ release: instanceRef, items: ['item1'] }],
        });
      } else {
        allRows.push({
          template_id: `tpl-${idx}-b-net`,
          name: `Audit Net ${idx}`,
          status: 'active',
          current_published_version: 1,
          revision: 1,
          composition: [{ release: netRef, items: ['item1'] }],
        });
      }
    }
    allRows.sort((a, b) => (a.template_id < b.template_id ? -1 : 1));

    const execute = vi.fn(async (sql: string, values: unknown[] = []) => {
      if (sql.startsWith('SET SESSION')) return [[], []];
      if (sql.includes('FROM monitoring_templates')) {
        const limitMatch = /LIMIT (\d+)/.exec(sql);
        const limit = limitMatch ? Number(limitMatch[1]) : 21;
        let filtered = [...allRows];
        const cursorMatch = sql.includes('template_id > ?');
        if (cursorMatch) {
          const cursor = String(values[values.length - 1]);
          filtered = filtered.filter(row => row.template_id > cursor);
        }
        return [filtered.slice(0, limit), []];
      }
      if (sql.includes('FROM metric_template_versions')) {
        const ids = new Set(values.map(String));
        const versionRows = allRows
          .filter(row => ids.has(row.template_id))
          .map(row => ({
            template_id: row.template_id,
            version: 1,
            content_hash: `sha256:${'a'.repeat(64)}`,
            status: 'published',
            package_composition: JSON.stringify(row.composition),
            item_count: 1,
            trigger_count: '1',
            discovery_count: 0,
            interval_ms: row.template_id === 'tpl-001-a-server' ? '180000' : null,
          }));
        return [versionRows, []];
      }
      return [[], []];
    });

    const fakePool = {
      execute,
      getConnection: vi.fn(async () => ({
        execute,
        beginTransaction: vi.fn(),
        commit: vi.fn(),
        rollback: vi.fn(),
        release: vi.fn(),
        destroy: vi.fn(),
      })),
    };
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(fakePool as any);

    const app = Fastify();
    await registerMetricTemplateRoutes(app, async (request) => {
      (request as any).user = { userId: 1, username: 'admin', roles: ['admin'], permissions: ['metric:view'], sessionVersion: 1, instanceScopes: {}, requestId: 'req-1' };
    });

    try {
      const fullRes = await app.inject({ method: 'GET', url: '/api/metrics/templates?resource_type=server&limit=50' });
      expect(fullRes.statusCode).toBe(200);
      const fullBody = fullRes.json();
      expect(fullBody.templates).toHaveLength(30);
      expect(fullBody.next_cursor).toBeNull();
      expect(fullBody.templates.every((t: any) => t.resource_types.includes('server'))).toBe(true);
      expect(fullBody.templates[0].current_version_summary).toEqual({ version: 1, item_count: 1,
        trigger_count: 1, discovery_count: 0, default_interval_ms: 180000 });
      expect(fullBody.templates[1].current_version_summary.default_interval_ms).toBe(serverPkg.recommendations.interval_ms);
      expect(execute.mock.calls.filter(([sql]) => sql.includes('FROM metric_template_versions'))).toHaveLength(2);

      const page1Res = await app.inject({ method: 'GET', url: '/api/metrics/templates?resource_type=server&limit=20' });
      expect(page1Res.statusCode).toBe(200);
      const page1 = page1Res.json();
      expect(page1.templates).toHaveLength(20);
      expect(page1.next_cursor).toBe(page1.templates[19].template_id);

      const page2Res = await app.inject({
        method: 'GET',
        url: `/api/metrics/templates?resource_type=server&limit=20&cursor=${encodeURIComponent(page1.next_cursor)}`,
      });
      expect(page2Res.statusCode).toBe(200);
      const page2 = page2Res.json();
      expect(page2.templates).toHaveLength(10);
      expect(page2.next_cursor).toBeNull();

      const pagedIds = [...page1.templates, ...page2.templates].map((t: any) => t.template_id);
      const fullIds = fullBody.templates.map((t: any) => t.template_id);
      expect(pagedIds).toEqual(fullIds);
    } finally {
      await app.close();
    }
  });

  it('returns the fixed-version cadence, item retention sources and discovery and trigger references to a viewer', async () => {
    const registry = createConfigurationRegistry();
    const release = registry.list().find(r => r.package.id === 'linux-host')!;
    const canonical_metric = { id: 'host.filesystem.used_bytes', semantic_version: '1.0.0' };
    const collector = release.package.collectors.find(entry => entry.mappings.some(mapping => mapping.metric.id === canonical_metric.id))!;
    const valueType = registry.catalog(release.package).find(entry => entry.id === canonical_metric.id)!.value_type;
    const template_id = 'tpl-linux';
    const published_at = '2026-01-02T00:00:00.000Z';
    const source_chain = { actor_id: null, request_id: 'catalog-fixture', base: null,
      created_at: published_at, published_at, retired_at: null, migration_ref: null };
    const composition = [{ release: packageReleaseRef(release.package), items: ['space'] }];
    const discovery = { rule_id: 'filesystems', name: '文件系统发现', item_ids: ['space'], identity_dimensions: ['mount'],
      timeout_ms: 5000, max_instances: 32, lost_after_ms: 300000, retire_after_ms: 86400000 };
    const trigger = { rule_id: 'space-warning', version: 2, scope: 'item:space' };
    const version: TemplateVersion = {
      template_id, version: 3, status: 'published', content_hash: `sha256:${'a'.repeat(64)}`,
      package_composition: composition, source_chain, published_at, retired_at: null,
      aggregate: {
        ...emptyDraftAggregate(template_id), package_composition: composition,
        items: [{ item_id: 'space', version: 1, interval_ms: 120000, retention: { trends_ms: 0 } }],
        triggers: [trigger], discovery_rules: [discovery],
        parameters: { schema: { interval_ms: { type: 'integer' } }, defaults: { interval_ms: 45000 } },
      },
      items: [{ template_id, item_id: 'space', version: 1, display_name: '文件系统已用空间', canonical_metric,
        unit: 'By', dimensions: { mount: '*', device: '*', fs_type: '*' }, collector_ref: {
          package_release: composition[0].release, implementation_id: collector.implementation_ref,
        }, params_default: {}, source_chain }],
    };
    vi.stubEnv('METRICS_RETENTION_ENABLED', 'true');
    vi.stubEnv('METRICS_RETENTION_RAW_MS', '86400000');
    vi.stubEnv('METRICS_RETENTION_HISTORY_MS', '2592000000');
    vi.stubEnv('METRICS_RETENTION_ATTEMPT_MS', '86400000');
    vi.stubEnv('METRICS_RETENTION_VALUE_TYPES_JSON', JSON.stringify({ [valueType]: 604800000 }));
    vi.stubEnv('METRICS_RETENTION_TREND_MS', undefined);
    vi.stubEnv('METRICS_RETENTION_TREND_VALUE_TYPES_JSON', undefined);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({} as NonNullable<ReturnType<typeof dbConnection.getPool>>);
    const readVersion = vi.spyOn(MySqlTemplateRepository.prototype, 'getVersion').mockResolvedValue(version);
    vi.spyOn(MySqlTemplateRepository.prototype, 'getTemplate').mockResolvedValue({ template_id, name: 'Linux 文件系统',
      current_published_version: 4, status: 'active', revision: 4, created_by: null,
      created_at: published_at, updated_at: published_at });

    const app = Fastify();
    await registerMetricTemplateRoutes(app, async (request) => {
      Object.assign(request, { user: { permissions: ['metric:view'] } });
    });
    try {
      const response = await app.inject(`/api/metrics/templates/${template_id}/versions/3`);
      expect(response.statusCode).toBe(200);
      expect(readVersion).toHaveBeenCalledWith(template_id, 3);
      expect(response.json()).toMatchObject({ template_name: 'Linux 文件系统', version: 3, resource_types: ['server'],
        default_interval_ms: 45000, discovery_rules: [discovery], trigger_refs: [trigger],
        items: [{ collector_method: 'ssh', interval_ms: 120000, interval_source: 'item', retention_policy: {
          history: { duration_ms: 604800000, source: 'platform' }, trends: { duration_ms: 0, source: 'item' },
        } }],
      });
    } finally {
      await app.close();
    }
  });
});
