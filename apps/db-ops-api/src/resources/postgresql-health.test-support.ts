import type { PackagePin } from '../contracts/metrics/templates.js';
import type { Resource } from '../contracts/metrics/index.js';
import { buildTemplateCollectionPlan } from '../metrics/bindings/plan.js';
import { resolveTemplateBinding } from '../metrics/bindings/resolve.js';
import type { PackageRegistry } from '../metrics/packages/model.js';
import { admin } from '../metrics/policy/test-support.js';
import type { TemplateRepository } from '../metrics/templates/repository.js';
import { MetricTemplateService } from '../metrics/templates/service.js';

export const uptime = 'db.uptime_seconds';
export const clients = 'postgresql.connections.client_total';
export const activity = 'postgresql.activity.count';
export const commits = 'postgresql.transactions.commit_total';

export function registeredPostgresqlRelease(registry: PackageRegistry, family: 'diagnostics' | 'representative'): PackagePin {
  const { id, version, digest } = registry.list().find(entry =>
    entry.package.id === `postgresql-${family}` && entry.package.version === (family === 'diagnostics' ? '1.2.0' : '1.1.0'),
  )!.package;
  return { id, version, digest };
}

export async function publishPostgresqlHealthFixture(repository: TemplateRepository, registry: PackageRegistry,
  release: PackagePin, inventory: Resource, selected: readonly string[], decidedAt: string, uptimeInterval?: number) {
  const templates = new MetricTemplateService(repository, registry, { now: () => decidedAt });
  const template = await templates.create(admin, { name: 'PostgreSQL health fixture' });
  const items = await Promise.all(selected.map(id => templates.selectMetric(admin, template.template_id, {
    package: release, metric: { id, semantic_version: '1.0.0' },
  })));
  const draft = (await repository.getDraft(template.template_id))!;
  const updated = await templates.updateDraft(admin, template.template_id, {
    expected_draft_revision: draft.revision, aggregate: { ...draft.aggregate,
      items: items.map(({ item }) => ({ item_id: item.item_id, version: item.version,
        ...(item.canonical_metric.id === uptime && uptimeInterval ? { interval_ms: uptimeInterval } : {}),
      })).sort((a, b) => a.item_id.localeCompare(b.item_id)),
    },
  });
  const published = await templates.publish(admin, template.template_id, {
    expected_revision: template.revision, expected_draft_revision: updated.revision,
  });
  const binding = { resource: { type: 'instance' as const, id: Number(inventory.id) }, revision: 1,
    package: null, group_id: null, overrides: {},
    template_pins: [{ template_id: template.template_id, version: published.version, content_hash: published.content_hash }] };
  const resolution = await resolveTemplateBinding({ ...binding, revision: 0 }, {
    resource: inventory, group: null, at: decidedAt,
    capabilities: items.map(({ item }) => ({ resource_id: inventory.id, metric: item.canonical_metric,
      method: 'sql', status: 'supported', evaluated_at: decidedAt,
      valid_until: new Date(Date.parse(decidedAt) + 600_000).toISOString(),
      basis: [{ kind: 'permission', evidence: 'fixed_read_succeeded' }],
    })),
  }, repository, registry);
  if (resolution.kind !== 'template_resolution') throw new Error('Expected a template resolution');
  return { binding, plan: buildTemplateCollectionPlan(resolution) };
}
