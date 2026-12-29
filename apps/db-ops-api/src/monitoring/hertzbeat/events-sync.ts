import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { ALLOWED_HERTZBEAT_APP_SET } from './app-profiles.js';
import type { HertzBeatBinding } from './bindings.js';
import { isSafeHertzBeatAppName, type HertzBeatResult } from './client.js';
import type { HertzBeatIntegrationIncidentTracker, SyncLaneOutcome } from './integration-incidents.js';
import { findHertzBeatAlertMetric } from './metric-catalog.js';
import { createHertzBeatMetricReader } from './metrics.js';
import type { Tier2AlertTarget, Tier2AlertTargetInput } from './tier2-alert-resolver.js';
import type { HertzBeatReader } from './transport.js';
import {
  alertAssociationBlocked, alertDimensionKeyForMetric, digest, eventPageSize, eventPollIntervalMs,
  matchPlatformAlert, matchResourceAlert, maxEventPage, parseEventPage, readVerifiedAlertRule, resolveAlertBindings,
  type AlertAssociationBinding, type EventKind, type EventPage, type PlatformAlertBinding, type ResourceAlertBinding,
  type SourceAlert, type SourceGroup, type VerifiedNativeAlertRule,
} from './events-source.js';

export interface HertzBeatEventOptions {
  sourceId: string; sourceUiOrigin?: string; reader: HertzBeatReader; bindings: readonly HertzBeatBinding[];
  dynamicBindings?: boolean; pool: () => Pool | null; env?: NodeJS.ProcessEnv;
  signal?: AbortSignal; now?: () => number; tailProgressPage?: Map<EventKind, number>; sourceKey?: string;
  resolveMonitorApp?: (monitorId: number) => Promise<string | null>;
  resolveTier2Target?: (alert: Tier2AlertTargetInput, excludedMonitorIds: ReadonlySet<number>) => Promise<Tier2AlertTarget | null>;
  probeWarehouse?: (signal?: AbortSignal) => Promise<HertzBeatResult<{ available: boolean }>>;
  incidentTracker?: HertzBeatIntegrationIncidentTracker;
}
export interface HertzBeatEventSyncStatus {
  upstreamStatus: 'fresh' | 'stale' | 'unavailable'; lastSuccessAt: number | null;
  lastCompleteAt?: number | null; scanStatus?: 'complete' | 'incomplete' | 'unavailable';
}
interface Checkpoint extends RowDataPacket {
  lane: EventKind; generation: number; next_page: number; last_success_ms: number | null; last_failure_ms: number | null;
  last_complete_ms: number | null; head_hash: Buffer | null; prior_page_hash: Buffer | null; source_total: number | null;
}
type Page = EventPage<SourceAlert | SourceGroup>;
type Cursor = Pick<Checkpoint, 'generation' | 'next_page' | 'head_hash' | 'prior_page_hash' | 'source_total'>;
interface VerifiedAlertAssociation { binding: AlertAssociationBinding; metricId: string | null; dimensionKey: Buffer | null; }
type PageReceipt = { item: SourceAlert | SourceGroup; association: VerifiedAlertAssociation | undefined; monitorId: number | null; app: string | null };

const samePage = (l: Page, r: Page) => l.count === r.count && l.idsHash.equals(r.idsHash);
const lanes = ['alert', 'group'] as const;
const staleMs = eventPollIntervalMs * 4;
const table = { alert: 'hertzbeat_alert_occurrences', group: 'hertzbeat_alert_groups' } as const;
const MAX_TIER2_APP_BACKFILL_PER_POLL = 20, MAX_TIER2_TARGET_CACHE_ENTRIES = 200;

export const configuredAlertBindings = (
  options: Pick<HertzBeatEventOptions, 'sourceId' | 'bindings' | 'env'>,
): readonly AlertAssociationBinding[] => resolveAlertBindings(options.sourceId, options.bindings, options.env);

export async function readHertzBeatEventStatus(pool: Pool, sourceId: string, now?: number): Promise<HertzBeatEventSyncStatus> {
  const { upstreamStatus, lastSuccessAt, lastCompleteAt, scanStatus } = await readHertzBeatSyncObservation(pool, sourceId, now);
  return { upstreamStatus, lastSuccessAt, lastCompleteAt, scanStatus };
}

export async function readHertzBeatSyncObservation(pool: Pool, sourceId: string, now?: number) {
  const [rows] = await pool.execute<Checkpoint[]>('SELECT * FROM hertzbeat_alert_sync WHERE source_id = ?', [sourceId]);
  const observedAt = now ?? Date.now();
  const lastSuccessAt = rows.length === lanes.length && rows.every((r) => r.last_success_ms !== null) ? Math.min(...rows.map((r) => Number(r.last_success_ms))) : null;
  const lastCompleteAt = rows.length === lanes.length && rows.every((r) => r.last_complete_ms !== null) ? Math.min(...rows.map((r) => Number(r.last_complete_ms))) : null;
  const completeFresh = lastCompleteAt !== null && observedAt - lastCompleteAt <= 30 * 60_000;
  let upstreamStatus: HertzBeatEventSyncStatus['upstreamStatus'] = 'fresh';
  let scanStatus: 'complete' | 'incomplete' | 'unavailable' = completeFresh ? 'complete' : 'incomplete';
  if (rows.length !== lanes.length || rows.some((r) => r.last_failure_ms !== null && (r.last_success_ms === null || Number(r.last_failure_ms) >= Number(r.last_success_ms)))) {
    upstreamStatus = scanStatus = 'unavailable';
  } else if (lastSuccessAt === null || observedAt - lastSuccessAt > staleMs || !completeFresh) {
    upstreamStatus = 'stale';
  }
  const lastCheckedAt = Math.max(0, ...rows.flatMap((r) => [Number(r.last_failure_ms), Number(r.last_success_ms)]));
  return { upstreamStatus, lastSuccessAt, lastCompleteAt, scanStatus, lastCheckedAt: lastCheckedAt || null, observedAt };
}

async function upsertAlert(
  conn: PoolConnection, sourceId: string, generation: number, time: number, alert: SourceAlert,
  association: VerifiedAlertAssociation | undefined, resolvedMonitorId: number | null, resolvedApp: string | null,
) {
  const invalidMetadata = (alert.monitorLabel !== null && alert.monitorId === null)
    || (alert.appLabel !== null && alert.app === null)
    || (alert.slideOwnerLabel !== null && alert.slideOwner === null) ? 1 : 0;
  const ownerKey = association?.binding.kind === 'resource' ? association.binding.binding.ownerKey : undefined;
  const safeAlertName = alert.alertName && ownerKey && (
    alert.alertName.toLowerCase().includes(ownerKey.toLowerCase())
    || (ownerKey.length >= 12 && alert.alertName.toLowerCase().includes(ownerKey.slice(0, 12).toLowerCase()))
  ) ? null : alert.alertName;
  await conn.execute(`UPDATE hertzbeat_alert_occurrences SET verification_pending = TRUE WHERE source_id = ? AND upstream_id = ? AND started_ms < ? AND ended_ms IS NULL AND verification_pending = FALSE`, [sourceId, alert.upstreamId, alert.startedAt]);
  await conn.execute(`INSERT INTO hertzbeat_alert_occurrences
    (source_id, upstream_id, started_ms, fingerprint_hash, active_ms, ended_ms, source_status, severity, rule_id, monitor_id, app, alert_name, metric_id, binding_key, dimension_key, checked_ms, seen_generation, verification_pending)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) AS incoming
    ON DUPLICATE KEY UPDATE
      verification_pending = CASE
        WHEN ? = 1 OR hertzbeat_alert_occurrences.fingerprint_hash <> incoming.fingerprint_hash OR NOT (hertzbeat_alert_occurrences.rule_id <=> incoming.rule_id)
          OR (hertzbeat_alert_occurrences.binding_key IS NULL AND hertzbeat_alert_occurrences.monitor_id IS NOT NULL AND NOT (hertzbeat_alert_occurrences.monitor_id <=> incoming.monitor_id))
          OR (hertzbeat_alert_occurrences.monitor_id IS NOT NULL AND incoming.monitor_id IS NOT NULL AND hertzbeat_alert_occurrences.monitor_id <> incoming.monitor_id)
          OR (hertzbeat_alert_occurrences.app IS NOT NULL AND incoming.app IS NOT NULL AND hertzbeat_alert_occurrences.app <> incoming.app)
          OR (hertzbeat_alert_occurrences.verification_pending = ${alertAssociationBlocked} AND hertzbeat_alert_occurrences.binding_key IS NULL
            AND (incoming.binding_key IS NOT NULL OR hertzbeat_alert_occurrences.monitor_id IS NULL OR hertzbeat_alert_occurrences.app IS NULL OR incoming.monitor_id IS NULL OR incoming.app IS NULL))
          OR (hertzbeat_alert_occurrences.binding_key IS NOT NULL AND (NOT (hertzbeat_alert_occurrences.binding_key <=> incoming.binding_key) OR NOT (hertzbeat_alert_occurrences.dimension_key <=> incoming.dimension_key)))
        THEN ${alertAssociationBlocked} ELSE FALSE END,
      active_ms = IF(hertzbeat_alert_occurrences.verification_pending = FALSE, COALESCE(GREATEST(hertzbeat_alert_occurrences.active_ms, incoming.active_ms), hertzbeat_alert_occurrences.active_ms, incoming.active_ms), hertzbeat_alert_occurrences.active_ms),
      source_status = IF(hertzbeat_alert_occurrences.verification_pending = FALSE AND hertzbeat_alert_occurrences.ended_ms IS NULL, incoming.source_status, hertzbeat_alert_occurrences.source_status),
      ended_ms = IF(hertzbeat_alert_occurrences.verification_pending = FALSE, COALESCE(hertzbeat_alert_occurrences.ended_ms, incoming.ended_ms), hertzbeat_alert_occurrences.ended_ms),
      monitor_id = IF(hertzbeat_alert_occurrences.verification_pending = FALSE, COALESCE(hertzbeat_alert_occurrences.monitor_id, incoming.monitor_id), hertzbeat_alert_occurrences.monitor_id),
      app = IF(hertzbeat_alert_occurrences.verification_pending = FALSE, COALESCE(hertzbeat_alert_occurrences.app, incoming.app), hertzbeat_alert_occurrences.app),
      alert_name = IF(hertzbeat_alert_occurrences.verification_pending = FALSE, COALESCE(hertzbeat_alert_occurrences.alert_name, incoming.alert_name), hertzbeat_alert_occurrences.alert_name),
      metric_id = IF(hertzbeat_alert_occurrences.verification_pending = FALSE AND hertzbeat_alert_occurrences.binding_key IS NULL, incoming.metric_id, hertzbeat_alert_occurrences.metric_id),
      dimension_key = IF(hertzbeat_alert_occurrences.verification_pending = FALSE AND hertzbeat_alert_occurrences.binding_key IS NULL, incoming.dimension_key, hertzbeat_alert_occurrences.dimension_key),
      binding_key = IF(hertzbeat_alert_occurrences.verification_pending = FALSE, COALESCE(hertzbeat_alert_occurrences.binding_key, incoming.binding_key), hertzbeat_alert_occurrences.binding_key),
      checked_ms = GREATEST(hertzbeat_alert_occurrences.checked_ms, incoming.checked_ms),
      seen_generation = GREATEST(hertzbeat_alert_occurrences.seen_generation, incoming.seen_generation)`,
  [sourceId, alert.upstreamId, alert.startedAt, digest(alert.fingerprint), alert.activeAt, alert.endedAt, alert.sourceStatus, alert.severity, alert.ruleId, resolvedMonitorId, resolvedApp, safeAlertName, association?.metricId ?? null, association?.binding.key ?? null, association?.dimensionKey ?? null, time, generation, invalidMetadata ? alertAssociationBlocked : 0, invalidMetadata]);
}

async function upsertGroup(conn: PoolConnection, sourceId: string, generation: number, time: number, group: SourceGroup) {
  await conn.execute(`INSERT INTO hertzbeat_alert_groups (source_id, upstream_id, checked_ms, seen_generation) VALUES (?, ?, ?, ?) AS incoming ON DUPLICATE KEY UPDATE checked_ms = incoming.checked_ms, seen_generation = incoming.seen_generation, verification_pending = FALSE`, [sourceId, group.upstreamId, time, generation]);
  const [[row]] = await conn.execute<RowDataPacket[]>('SELECT id FROM hertzbeat_alert_groups WHERE source_id = ? AND upstream_id = ?', [sourceId, group.upstreamId]);
  await conn.execute('DELETE FROM hertzbeat_alert_group_members WHERE group_id = ?', [row.id]);
  if (!group.members.length) return;
  await conn.execute(`INSERT INTO hertzbeat_alert_group_members (group_id, upstream_id, started_ms, fingerprint_hash) VALUES ${group.members.map(() => '(?, ?, ?, ?)').join(',')}`,
    group.members.flatMap((m) => [row.id, m.upstreamId, m.startedAt, digest(m.fingerprint)]));
}

export function createHertzBeatEventSync(options: HertzBeatEventOptions) {
  const { sourceId, reader, signal } = options, now = options.now ?? Date.now, metricReader = createHertzBeatMetricReader(reader);
  let running: Promise<HertzBeatEventSyncStatus> | undefined;
  const tailProgressPage = options.tailProgressPage ?? new Map<EventKind, number>();

  async function poll(): Promise<HertzBeatEventSyncStatus> {
    signal?.throwIfAborted();
    const pool = options.pool();
    if (!pool) throw new Error('HERTZBEAT_EVENT_STORE_UNAVAILABLE');
    const allBindings = configuredAlertBindings(options);
    const resourceBindings = allBindings.filter((b): b is ResourceAlertBinding => b.kind === 'resource');
    const platformBindings = allBindings.filter((b): b is PlatformAlertBinding => b.kind === 'platform');
    const knownInstances = new Set(resourceBindings.map((r) => r.binding.monitorInstance));
    const monitors = new Map<number, Promise<boolean>>(), nativeRules = new Map<number, Promise<VerifiedNativeAlertRule | null>>();
    const monitorApps = new Map<number, Promise<string | null>>(), tier2Targets = new Map<string, Promise<Tier2AlertTarget | null>>();
    const knownBindingApps = new Map<number, string>(allBindings.map((b) => [b.binding.monitorId, b.binding.app] as const));
    const excludedMonitorIds = new Set<number>(knownBindingApps.keys());
    const platformRuleIds = new Set<number>(platformBindings.map((p) => p.ruleId));

    const loadNativeRule = (ruleId: number) => {
      let pending = nativeRules.get(ruleId);
      if (!pending) {
        pending = readVerifiedAlertRule(reader, ruleId);
        nativeRules.set(ruleId, pending);
      }
      return pending;
    };

    const verifyResourceMonitor = (binding: HertzBeatBinding) => {
      let pending = monitors.get(binding.monitorId);
      if (!pending) {
        pending = Promise.all([metricReader.assertBoundMonitor(binding), metricReader.assertExclusiveHistoryKey(binding)]).then(() => true, () => false);
        monitors.set(binding.monitorId, pending);
      }
      return pending;
    };

    async function resolveAlertApp(alert: SourceAlert, association: VerifiedAlertAssociation | undefined): Promise<string | null> {
      if (association) return association.binding.binding.app;
      if (alert.app) return alert.app;
      if (alert.appLabel !== null) return null;
      if (!alert.monitorId) return null;
      const knownApp = knownBindingApps.get(alert.monitorId);
      if (knownApp) return knownApp;
      if (!options.resolveMonitorApp) return null;
      let lookup = monitorApps.get(alert.monitorId);
      if (!lookup) {
        if (monitorApps.size >= MAX_TIER2_APP_BACKFILL_PER_POLL) return null;
        lookup = options.resolveMonitorApp(alert.monitorId)
          .then((v) => { const norm = typeof v === 'string' ? v.trim().toLowerCase() : ''; return norm && isSafeHertzBeatAppName(norm) ? norm : null; })
          .catch(() => null);
        monitorApps.set(alert.monitorId, lookup);
      }
      return lookup;
    }

    async function resolveAlertMetadata(alert: SourceAlert, association: VerifiedAlertAssociation | undefined): Promise<{ monitorId: number | null; app: string | null }> {
      if ((alert.monitorLabel !== null && alert.monitorId === null)
        || (alert.appLabel !== null && alert.app === null)
        || (alert.slideOwnerLabel !== null && alert.slideOwner === null)) {
        return { monitorId: null, app: null };
      }
      if (association) return { monitorId: association.binding.binding.monitorId, app: association.binding.binding.app };
      if (alert.slideOwnerLabel !== null) return { monitorId: alert.monitorId, app: alert.app };
      if (alert.monitorLabel !== null) return { monitorId: alert.monitorId, app: await resolveAlertApp(alert, undefined) };
      const normalizedInstance = typeof alert.instance === 'string' ? alert.instance.trim().toLowerCase() : '';
      if (alert.ruleId !== null && normalizedInstance && !(alert.app !== null && ALLOWED_HERTZBEAT_APP_SET.has(alert.app)) && !platformRuleIds.has(alert.ruleId) && options.resolveTier2Target) {
        const key = `${alert.ruleId}|${normalizedInstance}`;
        let lookup = tier2Targets.get(key);
        if (!lookup && tier2Targets.size < MAX_TIER2_TARGET_CACHE_ENTRIES) {
          lookup = options.resolveTier2Target({ ruleId: alert.ruleId, instance: alert.instance, app: null }, excludedMonitorIds)
            .then((resolved) => {
              if (!resolved) return null;
              const { monitorId } = resolved, normalizedApp = typeof resolved.app === 'string' ? resolved.app.trim().toLowerCase() : '';
              return typeof monitorId === 'number' && Number.isSafeInteger(monitorId) && monitorId > 0 && normalizedApp
                && isSafeHertzBeatAppName(normalizedApp) && !ALLOWED_HERTZBEAT_APP_SET.has(normalizedApp) && !knownBindingApps.has(monitorId)
                ? { monitorId, app: normalizedApp } : null;
            }).catch(() => null);
          tier2Targets.set(key, lookup);
        }
        const resolved = lookup ? await lookup : null;
        if (resolved && (alert.app === null || alert.app === resolved.app)) return resolved;
      }
      return { monitorId: null, app: await resolveAlertApp(alert, undefined) };
    }

    async function verifiedAssociation(alert: SourceAlert): Promise<VerifiedAlertAssociation | undefined> {
      signal?.throwIfAborted();
      const platform = matchPlatformAlert(alert, platformBindings);
      if (platform) {
        const nativeRule = await loadNativeRule(platform.ruleId);
        if (nativeRule && nativeRule.ruleType === 'platform' && nativeRule.monitorId === platform.binding.monitorId
          && nativeRule.app === platform.binding.app && nativeRule.group === platform.metricGroup) {
          return { binding: platform, metricId: platform.metricId, dimensionKey: null };
        }
        return undefined;
      }
      if (alert.ruleId === null || !alert.instance || !knownInstances.has(alert.instance)) return undefined;
      if ((alert.monitorLabel !== null && alert.monitorId === null) || (alert.appLabel !== null && alert.app === null) || (alert.slideOwnerLabel !== null && alert.slideOwner === null)) {
        return undefined;
      }
      const nativeRule = await loadNativeRule(alert.ruleId);
      if (!nativeRule || nativeRule.ruleType === 'platform') return undefined;
      const matched = matchResourceAlert(alert, resourceBindings, nativeRule);
      if (!matched) return undefined;
      if (!await verifyResourceMonitor(matched.binding)) return undefined;
      const metric = nativeRule.metricId ? findHertzBeatAlertMetric(matched.binding.app, nativeRule.metricId) : undefined;
      return { binding: matched, metricId: metric?.id ?? null, dimensionKey: alertDimensionKeyForMetric(alert, metric) };
    }

    const read = async (lane: EventKind, page: number, recent = false, status?: 'firing' | 'resolved'): Promise<Page> => {
      signal?.throwIfAborted();
      const query = { page, pageSize: eventPageSize, ...(recent ? { sort: 'recent' as const } : {}), ...(status ? { status } : {}) };
      return lane === 'alert' ? parseEventPage('alert', await reader.read('alerts', query), page, now(), recent) : parseEventPage('group', await reader.read('groups', query), page, now(), recent);
    };

    const resolveReceipts = (page: Page): Promise<PageReceipt[]> =>
      Promise.all(page.items.map(async (item) => {
        if (!('sourceStatus' in item)) return { item, association: undefined, monitorId: null, app: null };
        const association = await verifiedAssociation(item);
        return { item, association, ...(await resolveAlertMetadata(item, association)) };
      }));

    const writeReceipts = async (conn: PoolConnection, gen: number, checkedAt: number, receipts: readonly PageReceipt[]) => {
      for (const { item, association, monitorId, app } of receipts) {
        signal?.throwIfAborted();
        if ('sourceStatus' in item) await upsertAlert(conn, sourceId, gen, checkedAt, item, association, monitorId, app);
        else await upsertGroup(conn, sourceId, gen, checkedAt, item);
      }
    };

    async function upsertTailProgress(lane: EventKind, head: Page, fallbackPage: number): Promise<void> {
      if (head.last || head.count <= eventPageSize) { tailProgressPage.delete(lane); return; }
      const lastPage = Math.min(maxEventPage, Math.ceil(head.count / eventPageSize) - 1);
      if (lastPage < 1) return;
      const candidate = tailProgressPage.get(lane) ?? Math.max(1, fallbackPage);
      const targetPage = candidate > lastPage ? 1 : candidate;
      let pageData: Page | undefined;
      try { pageData = await read(lane, targetPage); } catch { signal?.throwIfAborted(); return; }
      tailProgressPage.set(lane, targetPage >= lastPage ? 1 : targetPage + 1);
      if (!pageData.items.length) return;
      const receipts = await resolveReceipts(pageData);
      signal?.throwIfAborted();
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        const [[locked]] = await conn.execute<Checkpoint[]>('SELECT * FROM hertzbeat_alert_sync WHERE source_id = ? AND lane = ? FOR UPDATE', [sourceId, lane]);
        if (!locked) { await conn.rollback(); return; }
        await writeReceipts(conn, Number(locked.generation), now(), receipts);
        await conn.commit();
      } catch (error) { await conn.rollback().catch(() => undefined); throw error; } finally { conn.release(); }
    }

    async function persist(lane: EventKind, current: Cursor, next: Cursor, page: Page, completion: 'complete' | 'restart' | 'keep' = 'keep'): Promise<Cursor | null> {
      signal?.throwIfAborted();
      const receipts = await resolveReceipts(page);
      signal?.throwIfAborted();
      const conn = await pool.getConnection();
      try {
        signal?.throwIfAborted();
        await conn.beginTransaction();
        const [[locked]] = await conn.execute<Checkpoint[]>('SELECT * FROM hertzbeat_alert_sync WHERE source_id = ? AND lane = ? FOR UPDATE', [sourceId, lane]);
        if (Number(locked.generation) !== current.generation || Number(locked.next_page) !== current.next_page) { await conn.rollback(); return null; }
        const checkedAt = now();
        await writeReceipts(conn, completion === 'restart' ? next.generation : current.generation, checkedAt, receipts);
        if (completion === 'complete') {
          signal?.throwIfAborted();
          await conn.execute(`UPDATE ${table[lane]} SET verification_pending = TRUE WHERE source_id = ? AND seen_generation < ? AND verification_pending = FALSE${lane === 'alert' ? ' AND ended_ms IS NULL' : ''}`, [sourceId, current.generation]);
        }
        signal?.throwIfAborted();
        await conn.execute(
          `UPDATE hertzbeat_alert_sync SET generation = ?, next_page = ?, head_hash = ?, prior_page_hash = ?, source_total = ?, last_success_ms = ?,
             last_complete_ms = CASE ? WHEN 'complete' THEN ? WHEN 'restart' THEN NULL ELSE last_complete_ms END, last_failure_ms = NULL WHERE source_id = ? AND lane = ?`,
          [next.generation, next.next_page, next.head_hash, next.prior_page_hash, next.source_total, checkedAt, completion, checkedAt, sourceId, lane],
        );
        signal?.throwIfAborted();
        await conn.commit();
        return next;
      } catch (error) { await conn.rollback().catch(() => undefined); throw error; } finally { conn.release(); }
    }

    const reset = (c: Cursor): Cursor => ({ generation: c.generation + 1, next_page: 0, head_hash: null, prior_page_hash: null, source_total: null });
    const anchor = (c: Cursor, h: Page): Cursor => ({ ...c, next_page: 1, head_hash: h.idsHash, prior_page_hash: h.idsHash, source_total: h.count });

    async function sweep(lane: EventKind, checkpoint: Checkpoint) {
      let cursor: Cursor = { ...checkpoint, generation: Number(checkpoint.generation), next_page: Number(checkpoint.next_page) };
      const head = await read(lane, 0);
      const refreshHotAndFiring = async (cur: Cursor) => {
        let recent: Page | undefined;
        try { recent = await read(lane, 0, true); } catch { signal?.throwIfAborted(); }
        if (recent && !await persist(lane, cur, cur, recent)) return false;
        if (lane === 'alert') {
          for (let fp = 0; fp < 3; fp++) {
            let firing: Page | undefined;
            try { firing = await read('alert', fp, false, 'firing'); } catch { signal?.throwIfAborted(); break; }
            if (!firing?.items.length) break;
            if (!await persist(lane, cur, cur, firing)) return false;
            if (firing.last) break;
          }
        }
        return true;
      };

      if (cursor.next_page > 0 && (!cursor.head_hash?.equals(head.idsHash) || Number(cursor.source_total) !== head.count)) {
        const restarted = await persist(lane, cursor, anchor(reset(cursor), head), head, 'restart');
        if (restarted && !head.last) await refreshHotAndFiring(restarted);
        await upsertTailProgress(lane, head, cursor.next_page);
        return;
      }
      if (cursor.next_page > 0 && !head.last && !await refreshHotAndFiring(cursor)) return;
      if (head.last) {
        const confirmed = await read(lane, 0);
        await persist(lane, cursor, samePage(head, confirmed) ? reset(cursor) : anchor(reset(cursor), confirmed), confirmed, samePage(head, confirmed) ? 'complete' : 'restart');
        return;
      }
      const storedHead = await persist(lane, cursor, cursor.next_page ? cursor : anchor(cursor, head), head);
      if (!storedHead) return;
      cursor = storedHead;
      const page = cursor.next_page;
      if (page > maxEventPage) throw new Error('HERTZBEAT_EVENT_SCAN_LIMIT');
      const previous = page === 1 ? head : await read(lane, page - 1);
      if (previous.count !== head.count || !cursor.prior_page_hash?.equals(previous.idsHash)) { await persist(lane, cursor, reset(cursor), head, 'restart'); return; }
      const next = await read(lane, page);
      if (next.count !== head.count || previous.lastId === null || next.firstId === null || next.firstId >= previous.lastId) { await persist(lane, cursor, reset(cursor), head, 'restart'); return; }
      if (!next.last) { await persist(lane, cursor, { ...cursor, next_page: page + 1, prior_page_hash: next.idsHash }, next); return; }
      const confirmed = await read(lane, 0);
      if (!samePage(head, confirmed)) { await persist(lane, cursor, anchor(reset(cursor), confirmed), confirmed, 'restart'); return; }
      await persist(lane, cursor, reset(cursor), next, 'complete');
    }

    const laneOutcomes: SyncLaneOutcome[] = [];
    for (const lane of lanes) {
      signal?.throwIfAborted();
      try {
        await pool.execute('INSERT IGNORE INTO hertzbeat_alert_sync (source_id, lane) VALUES (?, ?)', [sourceId, lane]);
        const [[checkpoint]] = await pool.execute<Checkpoint[]>('SELECT * FROM hertzbeat_alert_sync WHERE source_id = ? AND lane = ?', [sourceId, lane]);
        await sweep(lane, checkpoint);
        laneOutcomes.push({ lane, ok: true });
      } catch (error) {
        signal?.throwIfAborted();
        laneOutcomes.push({ lane, ok: false, error });
        await pool.execute('UPDATE hertzbeat_alert_sync SET last_failure_ms = ? WHERE source_id = ? AND lane = ?', [now(), sourceId, lane]);
      }
    }
    signal?.throwIfAborted();
    const observation = await readHertzBeatSyncObservation(pool, sourceId, now());
    if (options.incidentTracker) {
      try {
        await options.incidentTracker.recordSyncTick(pool, { sourceId, sourceKey: options.sourceKey, observedAt: observation.observedAt, lanes: laneOutcomes, observation, probeWarehouse: options.probeWarehouse, signal });
      } catch { signal?.throwIfAborted(); console.warn('[HertzBeat] HERTZBEAT_INCIDENT_RECORD_FAILED'); }
    }
    return { upstreamStatus: observation.upstreamStatus, lastSuccessAt: observation.lastSuccessAt, lastCompleteAt: observation.lastCompleteAt, scanStatus: observation.scanStatus };
  }

  return { run(): Promise<HertzBeatEventSyncStatus> { running ??= poll().finally(() => { running = undefined; }); return running; } };
}

export interface DynamicHertzBeatEventSyncLifecycle {
  incidentTracker?: HertzBeatIntegrationIncidentTracker; pool?: () => Pool | null;
  inspectConfigState?: () => Promise<'enabled' | 'disabled' | 'unusable' | 'absent' | 'error'>;
  readUnusableSourceId?: () => Promise<string | null>; now?: () => number;
}

export function createDynamicHertzBeatEventSync(
  resolveOptions: () => Promise<HertzBeatEventOptions | undefined>, signal?: AbortSignal, lifecycle?: DynamicHertzBeatEventSyncLifecycle,
) {
  let activeSourceKey: string | null = null, running: Promise<HertzBeatEventSyncStatus | null> | undefined;
  const tailProgressPage = new Map<EventKind, number>();

  async function pollOnce(): Promise<HertzBeatEventSyncStatus | null> {
    signal?.throwIfAborted();
    const resolved = await resolveOptions();
    if (!resolved) {
      activeSourceKey = null; tailProgressPage.clear();
      const pool = lifecycle?.incidentTracker && lifecycle.pool ? lifecycle.pool() : null;
      if (pool && lifecycle?.incidentTracker) {
        try {
          const state = lifecycle.inspectConfigState ? await lifecycle.inspectConfigState() : 'disabled';
          const observedAt = (lifecycle.now ?? Date.now)();
          if (state === 'disabled' || state === 'absent') await lifecycle.incidentTracker.reconcileLifecycle(pool, { kind: 'disabled' }, observedAt);
          else if (state === 'unusable') await lifecycle.incidentTracker.reconcileLifecycle(pool, { kind: 'unusable', sourceId: (await lifecycle.readUnusableSourceId?.()) ?? 'default' }, observedAt);
        } catch { signal?.throwIfAborted(); console.warn('[HertzBeat] HERTZBEAT_INCIDENT_LIFECYCLE_FAILED'); }
      }
      return null;
    }
    const nextKey = resolved.sourceKey ?? resolved.sourceId;
    if (activeSourceKey !== nextKey) { activeSourceKey = nextKey; tailProgressPage.clear(); }
    return createHertzBeatEventSync({ ...resolved, signal: resolved.signal ?? signal, tailProgressPage, incidentTracker: resolved.incidentTracker ?? lifecycle?.incidentTracker }).run();
  }

  return { run(): Promise<HertzBeatEventSyncStatus | null> { running ??= pollOnce().finally(() => { running = undefined; }); return running; } };
}
