import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dbConnection } from '../../db-connection.js';
import { createConfigurationRegistry } from '../config/registry.js';
import { registerMetricTemplateRoutes } from './routes.js';

describe('GET /api/metrics/templates pagination & resource_type filtering', () => {
  afterEach(() => vi.restoreAllMocks());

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
});
