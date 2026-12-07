/** Exact server.ts process, disposable platform schema, API-only lease owner.
 * No worker may claim jobs, call a model or contact a target in this test. */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { TemplateAuthoringSchemas } from '../contracts/metrics/template-authoring.js';
import { startFeedbackFixture } from '../investigations/feedback-test-fixture.js';
import { createConfigurationRegistry } from '../metrics/config/registry.js';
import { RegisteredCapabilityCatalog } from '../metrics/templates/catalog.js';
import { emptyDraftAggregate, packageReleaseRef, templateContentHash } from '../metrics/templates/model.js';
import { MySqlTemplateRepository } from '../metrics/templates/mysql-repository.js';

const port = Number(process.env.OPERATIONS_TEST_MYSQL_PORT ?? process.env.AGENT_RUN_TEST_MYSQL_PORT ?? 0);
describe.skipIf(!port)('P10 actual server process registration', () => {
  it('serves authenticated operations from server.ts while an isolated lease prevents all workers', async () => {
    process.env.T11_TEST_MYSQL_PASSWORD = process.env.OPERATIONS_TEST_MYSQL_PASSWORD ?? process.env.AGENT_RUN_TEST_MYSQL_PASSWORD ?? '';
    const fixture = await startFeedbackFixture(port);
    const listener = createServer(); await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
    const httpPort = (listener.address() as { port: number }).port;
    await new Promise<void>(resolve => listener.close(() => resolve()));
    let child: ChildProcess | undefined, output = '';
    try {
      await fixture.rows("INSERT INTO worker_leases(lease_name,owner_id,fencing_token,expires_at) VALUES('slide-singleton-workers','p10-test-reserved',1,DATE_ADD(NOW(),INTERVAL 5 MINUTE))");
      child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], { cwd: process.cwd(), env: {
        ...process.env, NODE_ENV: 'test', DB_HOST: '127.0.0.1', DB_PORT: String(port), DB_USER: 'root',
        DB_PASSWORD: process.env.T11_TEST_MYSQL_PASSWORD, DB_NAME: fixture.database,
        PORT: String(httpPort), JWT_SECRET_KEY: fixture.secret, ENCRYPTION_KEY: randomBytes(32).toString('hex'),
        INVESTIGATION_SYSTEM_EVENTS_ENABLED: 'false', INVESTIGATION_SYSTEM_AUTO_ENABLED: 'false',
        OPERATIONS_CONTEXT_ENABLED: 'true', OPERATIONS_CASES_ENABLED: 'true', OPERATIONS_BASELINES_ENABLED: 'false',
        OPERATIONS_ATTENTION_ENABLED: 'false', OPERATIONS_ACTION_PLANS_ENABLED: 'false',
        OPERATIONS_ACTION_DISPATCH_ENABLED: 'false', OPERATIONS_STOP_NEW_DISPATCH: 'true',
      }, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout!.on('data', chunk => { output += chunk; }); child.stderr!.on('data', chunk => { output += chunk; });
      const deadline = Date.now() + 30_000;
      while (!output.includes('服务器已启动') && Date.now() < deadline && child.exitCode === null) await new Promise(resolve => setTimeout(resolve, 50));
      expect(output, 'actual server must finish API-only initialization').toContain('WORKER_LEASE_UNAVAILABLE');
      const headers = { Authorization: `Bearer ${fixture.tokens.owner}` };
      const read = (path: string) => fetch(`http://127.0.0.1:${httpPort}${path}`, { headers });
      const libraryPath = '/api/metrics/templates/library';
      const readLibrary = () => read(libraryPath);
      const empty = await readLibrary();
      expect(empty.status).toBe(200);
      expect(await empty.json()).toEqual({ templates: [], can_manage: false });

      const repository = new MySqlTemplateRepository(fixture.pool);
      const now = '2026-11-01T00:00:00.000Z';
      const candidates = new RegisteredCapabilityCatalog(createConfigurationRegistry()).candidates();
      const candidate = candidates.find(candidate => candidate.resource_type === 'server')!;
      const staleDigest = `sha256:${'0'.repeat(64)}`;
      const create = async (id: string, name: string, actor: number | null, metrics: typeof candidates) => {
        const input = metrics.map((metric, index) => ({
          template_id: id, item_id: `item-${String(index).padStart(3, '0')}`, display_name: metric.display_name_default,
          canonical_metric: metric.metric, unit: metric.unit, dimensions: {},
          collector_ref: { package_release: metric.package_release, implementation_id: metric.implementation_id },
          params_default: {}, source_chain: { actor_id: actor, request_id: 'server-composition', base: null,
            created_at: now, published_at: now, retired_at: null, migration_ref: null },
        }));
        const aggregate = { ...emptyDraftAggregate(id),
          items: input.map(item => ({ item_id: item.item_id, version: 1 })) };
        const items = await repository.create({
          template_id: id, name, status: 'draft', current_published_version: null,
          revision: 0, created_by: actor, created_at: now, updated_at: now,
        }, { template_id: id, revision: 0, aggregate, published_version: null, updated_by: actor, updated_at: now }, input);
        return { items, aggregate };
      };
      const publish = async (id: string, stored: Awaited<ReturnType<typeof create>>, actorId: number | null) => {
        const byRelease = new Map<string, string[]>();
        for (const item of stored.items) {
          const release = item.collector_ref.package_release;
          byRelease.set(release, [...(byRelease.get(release) ?? []), item.item_id]);
        }
        const packageComposition = [...byRelease.keys()].sort().map(release => ({ release, items: byRelease.get(release)! }));
        const aggregate = { ...stored.aggregate, package_composition: packageComposition };
        await repository.publish({
          templateId: id, expectedTemplateRevision: 0, expectedDraftRevision: 0,
          contentHash: templateContentHash(aggregate), aggregate, items: stored.items, packageComposition,
          sourceChain: stored.items[0].source_chain, publishedAt: now, draftUpdatedAt: now, actorId,
        });
      };
      await publish('builtin-library', await create('builtin-library', '内置测试模板', null, [candidate]), null);
      const distinctMetrics = [...new Map(candidates.map(metric => [metric.metric.id, metric])).values()];
      // MAX-740: one draft exceeds the production pool's 10 connections + 100 waiters.
      const draftMetrics = [
        ...distinctMetrics.filter(metric => metric.resource_type === 'instance').slice(0, 96),
        ...distinctMetrics.filter(metric => metric.resource_type === 'server').slice(0, 16),
      ];
      expect(draftMetrics).toHaveLength(112);
      const custom = await create('custom-library', '自定义测试模板', 101, draftMetrics);
      await repository.putItemVersion({ ...custom.items[0], display_name: '未纳入草稿的新版本' });
      const populated = await readLibrary();
      expect(populated.status, await populated.clone().text()).toBe(200);
      const library = TemplateAuthoringSchemas.TemplateLibrary.parse(await populated.json());
      expect(library).toMatchObject({ can_manage: false, templates: [
        { template: { template_id: 'builtin-library', current_published_version: 1 }, builtin: true,
          item_count: 1, trigger_count: 0, discovery_count: 0, resource_types: ['server'] },
        { template: { template_id: 'custom-library', current_published_version: null }, builtin: false,
          item_count: 112, trigger_count: 0, discovery_count: 0, resource_types: ['instance', 'server'] },
      ] });
      const editor = await read('/api/metrics/templates/custom-library/editor');
      expect(editor.status).toBe(200);
      const editorBody = await editor.json() as { items: Array<{ item_id: string; version: number }> };
      expect(editorBody.items.map(({ item_id, version }) => ({ item_id, version }))).toEqual(custom.aggregate.items);
      const resourceCatalog = await read('/api/metrics/templates?resource_type=server');
      expect(resourceCatalog.status).toBe(200);
      expect(await resourceCatalog.json()).toMatchObject({ templates: [
        { template_id: 'builtin-library', current_published_version: 1, resource_types: ['server'],
          versions: [{ version: 1 }] },
      ] });
      await fixture.rows('RENAME TABLE metric_template_item_versions TO offline_template_item_versions');
      try {
        const unavailable = await readLibrary();
        expect(unavailable.status).toBe(503);
        expect(await unavailable.json()).toEqual({ error: 'INTERNAL_ERROR' });
      } finally {
        await fixture.rows('RENAME TABLE offline_template_item_versions TO metric_template_item_versions');
      }
      const recovered = await readLibrary();
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toEqual(library);

      const oldPostgresMetrics = candidates.filter(metric => metric.package.id === 'postgresql-diagnostics'
        && metric.package.version === '1.2.0').slice(0, 2);
      expect(oldPostgresMetrics).toHaveLength(2);
      const stale = await create('stale-library', '发布模板含旧摘要', 101, [
        ...oldPostgresMetrics.map(metric => ({ ...metric,
          package_release: packageReleaseRef({ ...metric.package, digest: staleDigest }) })), candidate,
      ]);
      await publish('stale-library', stale, 101);
      const unknown = await create('unknown-library', '草稿含缺失采集包', 101, [{ ...candidate,
        package_release: packageReleaseRef({ id: 'removed-fixture-package', version: '9.0.0', digest: staleDigest }),
      }]);
      const stalePackage = [{ id: 'postgresql-diagnostics', version: '1.2.0' }];
      const unknownPackage = [{ id: 'removed-fixture-package', version: '9.0.0' }];
      const partial = await readLibrary();
      expect(partial.status, await partial.clone().text()).toBe(200);
      const partialRows = TemplateAuthoringSchemas.TemplateLibrary.parse(await partial.json()).templates;
      expect(partialRows.slice(0, 2)).toEqual(library.templates);
      expect(partialRows.slice(2)).toMatchObject([
        { template: { template_id: 'stale-library', current_published_version: 1 }, item_count: 3,
          resource_types: ['instance', 'server'], unavailable_releases: stalePackage },
        { template: { template_id: 'unknown-library', current_published_version: null }, item_count: 1,
          resource_types: [], unavailable_releases: unknownPackage },
      ]);
      const staleEditorPath = '/api/metrics/templates/stale-library/editor';
      const staleEditor = await read(staleEditorPath);
      expect(staleEditor.status, await staleEditor.clone().text()).toBe(200);
      expect(await staleEditor.json()).toMatchObject({ current: { version: 1, items: stale.items },
        versions: [{ version: 1, items: stale.items }], default_interval_ms: null, unavailable_releases: stalePackage });
      const unknownEditorPath = '/api/metrics/templates/unknown-library/editor';
      const unknownEditor = await read(unknownEditorPath);
      expect(unknownEditor.status).toBe(200);
      expect(await unknownEditor.json()).toMatchObject({ current: null, items: unknown.items,
        default_interval_ms: null, unavailable_releases: unknownPackage });

      const post = (path: string, body: unknown) => fetch(`http://127.0.0.1:${httpPort}${path}`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const createTemplate = () => post('/api/metrics/templates', { name: '授权创建的模板', operation_key: 'composition-create-template' });
      expect((await createTemplate()).status).toBe(403);
      await fixture.rows("INSERT INTO role_permissions(role_id,permission_id) SELECT 101,id FROM permissions WHERE code='metric:manage'");
      expect(await (await readLibrary()).json()).toMatchObject({ can_manage: true });
      expect((await createTemplate()).status).toBe(200);
      expect(await (await read(staleEditorPath)).json()).toMatchObject({ can_manage: true, unavailable_releases: stalePackage });
      const publishStale = await post('/api/metrics/templates/stale-library/publish', {
        operation_key: 'publish-stale', expected_revision: 1, expected_draft_revision: 1,
      });
      expect(publishStale.status).toBe(422);
      expect(await publishStale.json()).toEqual({ error: 'TEMPLATE_PIN_NOT_FOUND' });

      // A diagnosed draft is still editable. Its current snapshot and draft may diverge.
      const replacement = await post('/api/metrics/templates/unknown-library/item', {
        operation_key: 'repair-item', item_id: 'item-000', metric: candidate.metric, package: candidate.package,
      });
      expect(replacement.status, await replacement.clone().text()).toBe(200);
      const { item } = TemplateAuthoringSchemas.TemplateAuthoringResult.parse(await replacement.json());
      expect(item?.version).toBe(2);
      const repaired = await post('/api/metrics/templates/unknown-library/save', {
        operation_key: 'repair-draft', name: '草稿含缺失采集包', expected_revision: 0, expected_draft_revision: 0,
        aggregate: { ...unknown.aggregate, items: [{ item_id: item!.item_id, version: item!.version }] },
        publish: true, item_names: [],
      });
      expect(repaired.status, await repaired.clone().text()).toBe(200);
      const repairedEditor = TemplateAuthoringSchemas.TemplateEditor.parse(await (await read(unknownEditorPath)).json());
      expect(repairedEditor).not.toHaveProperty('unavailable_releases');
      expect(repairedEditor.default_interval_ms).toBe(candidate.default_interval_ms);
      const restoreDraft = await post('/api/metrics/templates/unknown-library/draft', {
        operation_key: 'draft-with-legacy-item', expected_draft_revision: repairedEditor.draft.revision, aggregate: unknown.aggregate,
      });
      expect(restoreDraft.status, await restoreDraft.clone().text()).toBe(200);
      expect(await (await read(unknownEditorPath)).json()).toMatchObject({
        current: { version: 1, items: [item] }, items: unknown.items,
        default_interval_ms: candidate.default_interval_ms, unavailable_releases: unknownPackage,
      });
      await fixture.rows("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=101 AND p.code='metric:manage'");

      // MAX-245 publication regression: exercise the production registrations,
      // including MAX-241's resource read route, with live grants and real schema.
      const resourceMetricPaths = ['/api/metrics/discovery/instance/101', '/api/metrics/template-bindings/instance/101/effective-triggers'];
      const metricPaths = [
        libraryPath,
        '/api/metrics/templates/capabilities',
        staleEditorPath,
        ...resourceMetricPaths,
      ];
      for (const path of metricPaths) {
        const result = await read(path);
        expect(result.status, `${path}: ${await result.text()}`).toBe(200);
        expect(result.headers.get('cache-control')).toContain('no-store');
        expect((await fetch(`http://127.0.0.1:${httpPort}${path}`)).status).toBe(401);
      }
      expect((await read('/api/metrics/discovery/instance/999')).status).toBe(403);
      const invalidPreview = await fetch(`http://127.0.0.1:${httpPort}/api/metrics/templates/unknown/discovery-preview`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ unexpected: true }),
      });
      expect(invalidPreview.status).toBe(400);
      await fixture.rows("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=101 AND p.code='metric:view'");
      for (const path of metricPaths) expect((await read(path)).status, path).toBe(403);
      await fixture.rows("INSERT INTO role_permissions(role_id,permission_id) SELECT 101,id FROM permissions WHERE code='metric:view'");
      await fixture.rows('DELETE FROM instance_permissions WHERE user_id=101 AND instance_id=101');
      for (const path of resourceMetricPaths) expect((await read(path)).status, path).toBe(403);
      const response = await fetch(`http://127.0.0.1:${httpPort}/api/operations/knowledge`, { headers });
      expect(response.status).toBe(404); // authenticated original role has no new permission
      await fixture.rows("INSERT INTO role_permissions(role_id,permission_id) SELECT 101,id FROM permissions WHERE code='operations:cases:view'");
      const allowed = await fetch(`http://127.0.0.1:${httpPort}/api/operations/knowledge`, { headers });
      expect(allowed.status).toBe(200); expect((await allowed.json() as any).qualification).toBe('not_qualified');
      await fixture.rows("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=101 AND p.code='operations:cases:view'");
      expect((await fetch(`http://127.0.0.1:${httpPort}/api/operations/knowledge`, { headers })).status).toBe(404);
      const anon = await fetch(`http://127.0.0.1:${httpPort}/api/operations/knowledge`); expect(anon.status).toBe(401);
      const noExecute = await fetch(`http://127.0.0.1:${httpPort}/api/operations/actions/execute`, { method: 'POST', headers }); expect(noExecute.status).toBe(404);
      const [lease] = await fixture.rows("SELECT owner_id FROM worker_leases WHERE lease_name='slide-singleton-workers'"); expect(lease.owner_id).toBe('p10-test-reserved');
      expect((await fixture.rows('SELECT COUNT(*) n FROM action_executions'))[0].n).toBe(0);
    } finally {
      if (child && child.exitCode === null) {
        const exited = once(child, 'exit'); child.kill('SIGTERM');
        const timeout = setTimeout(() => child?.kill('SIGKILL'), 10_000);
        await exited; clearTimeout(timeout);
      }
      await writeFile('.p10-server-process.log', output);
      await fixture.close();
    }
  }, 60_000);
});
