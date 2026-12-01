import type { Pool, RowDataPacket } from 'mysql2/promise';
import { ActorAuthenticationError, actorContextService, type ActorContext } from '../../auth/actor-context.js';
import { hasPermission } from '../../auth/require-permission.js';
import type { HashId, TemplatePin } from '../../contracts/metrics/templates.js';
import { canManageResource, canReadResource } from '../../resources/resource-service.js';
import { decodeBindingPayload, encodeTemplatePendingPayload } from '../bindings/persistence-codec.js';
import { buildTemplateCollectionPlan } from '../bindings/plan.js';
import { resolveTemplateBinding } from '../bindings/resolve.js';
import { configurationInventory } from '../config/inventory.js';
import type { PackageRegistry } from '../packages/model.js';
import { appendConfigurationHistory } from '../policy/configuration-history.js';
import type { Group, Ref } from '../policy/model.js';
import { compileTriggerSnapshot } from '../triggers/compile.js';
import { mysqlTriggerCatalog, stageTriggerSnapshot } from '../triggers/persistence.js';
import { resolveTriggerRules } from '../triggers/resolve.js';
import { connectionTemplatePool } from './binding-service.js';
import { MySqlTemplateRepository } from './mysql-repository.js';

export interface TemplateSyncSummary {
  status?: 'completed' | 'partial' | 'failed' | 'skipped';
  error?: string;
  total: number;
  synced: number;
  skipped: Array<{ resource: Ref; reason: string }>;
}

export type SyncActorReloader = (
  actor: ActorContext,
  connection: { execute: (sql: string, values?: unknown[]) => Promise<any> },
  locking?: boolean,
) => Promise<ActorContext>;

const defaultReload: SyncActorReloader = (actor, connection, locking = true) =>
  actorContextService.revalidateActorOn(connection, actor, actor.requestId, locking);

const syncReason = (error: unknown): string => {
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{2,}$/.test(error.message)) return error.message;
  return 'TEMPLATE_SYNC_FAILED';
};

/**
 * Automatically sync a saved template's latest internal snapshot to every
 * resource currently bound to that template. Each resource syncs in its own
 * isolated transaction using the shared policy lock order so an incompatible
 * resource never blocks the template save or other compatible resources, and
 * neither concurrent scheduling nor revoked permissions can corrupt bindings.
 */
export async function syncBoundResourcesForTemplate(
  pool: Pool,
  actor: ActorContext,
  templateId: string,
  pin: TemplatePin,
  registry: PackageRegistry,
  reload: SyncActorReloader = defaultReload,
): Promise<TemplateSyncSummary> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    'SELECT resource_key, payload FROM metric_policy_bindings ORDER BY resource_key',
  );
  const targets: Array<{ resourceKey: string; resource: Ref }> = [];
  for (const row of rows) {
    try {
      const stored = decodeBindingPayload(row.payload);
      if (stored.kind === 'template_pending' && stored.binding.template_pins.some(entry => entry.template_id === templateId)) {
        targets.push({ resourceKey: String(row.resource_key), resource: stored.binding.resource });
      }
    } catch {
      // Ignore malformed/unrelated legacy rows during template fan-out.
    }
  }
  const summary: TemplateSyncSummary = { status: 'completed', total: 0, synced: 0, skipped: [] };
  let abortedForAuth = false;
  for (const target of targets) {
    if (abortedForAuth) break;
    const connection = await pool.getConnection();
    let reusable = false;
    let visibleToActor = false;
    try {
      await connection.execute('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await connection.beginTransaction();
      // Match scheduler and binding-host lock order: policy lock -> binding row.
      await connection.execute('SELECT id FROM metric_policy_lock WHERE id = 1 FOR UPDATE');
      const [lockedRows] = await connection.execute<RowDataPacket[]>(
        'SELECT resource_key, group_id, payload, capabilities FROM metric_policy_bindings WHERE resource_key = ? FOR UPDATE',
        [target.resourceKey],
      );
      let liveActor: ActorContext;
      try {
        liveActor = await reload(actor, connection as any, true);
      } catch (authError) {
        await connection.rollback();
        reusable = true;
        abortedForAuth = true;
        if (!(authError instanceof ActorAuthenticationError)) {
          summary.error = syncReason(authError);
        } else {
          summary.error = 'POLICY_AUTH_REQUIRED';
        }
        break;
      }
      if (!hasPermission(new Set(liveActor.permissions), 'metric:manage')) {
        await connection.rollback();
        reusable = true;
        abortedForAuth = true;
        summary.error = 'TEMPLATE_FORBIDDEN';
        break;
      }
      if (!lockedRows[0]) {
        await connection.commit();
        reusable = true;
        continue;
      }
      const stored = decodeBindingPayload(lockedRows[0].payload);
      if (stored.kind !== 'template_pending') {
        await connection.commit();
        reusable = true;
        continue;
      }
      const existingPin = stored.binding.template_pins.find(entry => entry.template_id === templateId);
      if (!existingPin) {
        await connection.commit();
        reusable = true;
        continue;
      }
      visibleToActor = canReadResource(liveActor, target.resource);
      if (!canManageResource(liveActor, target.resource)) {
        await connection.rollback();
        reusable = true;
        if (visibleToActor) {
          summary.total += 1;
          summary.skipped.push({ resource: target.resource, reason: 'RESOURCE_FORBIDDEN' });
        }
        continue;
      }
      visibleToActor = true;
      summary.total += 1;
      // Enforce monotonic pin progression and idempotency inside the lock so replays
      // or out-of-order late publishes never re-bump revisions or downgrade a newer pin.
      if (existingPin.version > pin.version) {
        await connection.commit();
        reusable = true;
        summary.skipped.push({ resource: target.resource, reason: 'TEMPLATE_SYNC_SUPERSEDED' });
        continue;
      }
      if (existingPin.version === pin.version) {
        await connection.commit();
        reusable = true;
        summary.skipped.push({
          resource: target.resource,
          reason: existingPin.content_hash === pin.content_hash ? 'TEMPLATE_ALREADY_SYNCED' : 'TEMPLATE_REVISION_CONFLICT',
        });
        continue;
      }
      const nextPins = stored.binding.template_pins
        .map(entry => (entry.template_id === templateId ? { ...pin } : entry))
        .sort((a, b) => (a.template_id < b.template_id ? -1 : 1));
      const groupId = stored.binding.group_id;
      const [groups] = groupId === null
        ? [[]]
        : await connection.execute<RowDataPacket[]>('SELECT payload FROM metric_policy_groups WHERE id = ?', [groupId]);
      const group: Group | null = typeof groups[0]?.payload === 'string'
        ? JSON.parse(groups[0].payload)
        : groups[0]?.payload ?? null;
      const capabilities = typeof lockedRows[0].capabilities === 'string'
        ? JSON.parse(lockedRows[0].capabilities)
        : lockedRows[0].capabilities;
      const inventory = await configurationInventory(target.resource, connection);
      const at = new Date().toISOString();
      const baseRevision = stored.binding.revision;
      const nextRevision = baseRevision + 1;
      const baseCandidate = {
        ...stored.binding,
        template_pins: nextPins,
      };
      const candidate = {
        ...baseCandidate,
        revision: nextRevision,
      };
      const repository = new MySqlTemplateRepository(connectionTemplatePool(connection));
      const resolution = await resolveTemplateBinding(baseCandidate, {
        resource: inventory,
        group,
        capabilities,
        at,
      }, repository, registry);
      if (resolution.kind !== 'template_resolution' || !resolution.executable) {
        await connection.rollback();
        reusable = true;
        summary.skipped.push({ resource: target.resource, reason: 'TEMPLATE_BINDING_NOT_EXECUTABLE' });
        continue;
      }
      const plan = buildTemplateCollectionPlan(resolution, { discoverCapabilities: true });
      const payload = encodeTemplatePendingPayload({
        binding: candidate,
        base_revision: baseRevision,
        target_revision: nextRevision,
        plan,
        resolution_identity: plan.identity as HashId,
        operation_key: `template-auto-sync:${templateId}:v${pin.version}`,
        decided_at: at,
        published_at: at,
        applied_revision: stored.application.applied_revision,
        previous_resolution_identity: stored.effective?.resolution_identity ?? null,
        previous_effective: stored.effective,
      });
      const [updated] = await connection.execute<any>(
        "UPDATE metric_policy_bindings SET payload = ? WHERE resource_key = ? AND JSON_EXTRACT(payload, '$.binding.revision') = ?",
        [payload, target.resourceKey, baseRevision],
      );
      if (updated && typeof updated.affectedRows === 'number' && updated.affectedRows !== 1) {
        throw new Error('TEMPLATE_REVISION_CONFLICT');
      }
      await appendConfigurationHistory(connection, payload, 'publication', at);
      const hadTriggers = (stored.pending.plan?.triggers ?? []).some(entry => entry.refs.length > 0);
      const hasTriggers = resolution.triggers.some(entry => entry.refs.length > 0);
      if (hasTriggers || hadTriggers) {
        const rules = await resolveTriggerRules(resolution, mysqlTriggerCatalog(connection as any), repository);
        await stageTriggerSnapshot(connection as any, compileTriggerSnapshot({ ...rules, config_revision: nextRevision }));
      }
      await connection.commit();
      reusable = true;
      summary.synced += 1;
    } catch (error) {
      try { await connection.rollback(); reusable = true; } catch { /* destroy */ }
      if (visibleToActor) {
        summary.skipped.push({ resource: target.resource, reason: syncReason(error) });
      }
    } finally {
      if (reusable) connection.release();
      else connection.destroy();
    }
  }
  if (abortedForAuth) {
    summary.status = summary.synced > 0 ? 'partial' : 'failed';
  }
  return summary;
}
