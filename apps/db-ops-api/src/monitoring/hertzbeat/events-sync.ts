import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { alertRuleBindingsService } from './alert-rule-bindings-service.js';
import { ALLOWED_HERTZBEAT_APP_SET } from './app-profiles.js';
import type { HertzBeatBinding } from './bindings.js';
import { isSafeHertzBeatAppName, type HertzBeatResult } from './client.js';
import type { HertzBeatConfigExecutor } from './config-service.js';
import type {
  HertzBeatIntegrationIncidentTracker,
  SyncLaneOutcome,
} from './integration-incidents.js';
import { createHertzBeatMetricReader } from './metrics.js';
import type { Tier2AlertTarget, Tier2AlertTargetInput } from './tier2-alert-resolver.js';
import type { HertzBeatReader } from './transport.js';
import {
  alertAssociationBlocked, alertDimensionKey, assertAlertRule, digest, eventPageSize, eventPollIntervalMs, matchAlertRule, maxEventPage, parseEventPage, resolveAlertRuleBindings,
  type AlertRuleBinding, type EventKind, type EventPage, type SourceAlert, type SourceGroup,
} from './events-source.js';

export interface HertzBeatEventOptions {
  sourceId: string;
  sourceUiOrigin?: string;
  reader: HertzBeatReader;
  bindings: readonly HertzBeatBinding[];
  dynamicBindings?: boolean;
  pool: () => Pool | null;
  rules?: readonly AlertRuleBinding[];
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  now?: () => number;
  tailProgressPage?: Map<EventKind, number>;
  sourceKey?: string;
  resolveMonitorApp?: (monitorId: number) => Promise<string | null>;
  resolveTier2Target?: (
    alert: Tier2AlertTargetInput,
    excludedMonitorIds: ReadonlySet<number>,
  ) => Promise<Tier2AlertTarget | null>;
  probeWarehouse?: (signal?: AbortSignal) => Promise<HertzBeatResult<{ available: boolean }>>;
  incidentTracker?: HertzBeatIntegrationIncidentTracker;
}
export interface HertzBeatEventSyncStatus {
  upstreamStatus: 'fresh' | 'stale' | 'unavailable';
  lastSuccessAt: number | null;
  lastCompleteAt?: number | null;
  scanStatus?: 'complete' | 'incomplete' | 'unavailable';
}
interface Checkpoint extends RowDataPacket {
  lane: EventKind;
  generation: number;
  next_page: number;
  last_success_ms: number | null;
  last_failure_ms: number | null;
  last_complete_ms: number | null;
  head_hash: Buffer | null;
  prior_page_hash: Buffer | null;
  source_total: number | null;
}
type Page = EventPage<SourceAlert | SourceGroup>;
type Cursor = Pick<Checkpoint, 'generation' | 'next_page' | 'head_hash' | 'prior_page_hash' | 'source_total'>;
const samePage = (left: Page, right: Page) => left.count === right.count && left.idsHash.equals(right.idsHash);
const lanes = ['alert', 'group'] as const;
const staleMs = eventPollIntervalMs * 4;
const table = { alert: 'hertzbeat_alert_occurrences', group: 'hertzbeat_alert_groups' } as const;
export const configuredRules = async (
  options: Pick<HertzBeatEventOptions, 'sourceId' | 'bindings' | 'pool' | 'rules' | 'env'>,
  executor?: unknown,
): Promise<readonly AlertRuleBinding[]> => {
  if (options.rules) return options.rules;
  const exec = (executor && typeof (executor as HertzBeatConfigExecutor).execute === 'function'
    ? executor as HertzBeatConfigExecutor
    : options.pool() as unknown as HertzBeatConfigExecutor | null);
  const entries = await alertRuleBindingsService.readEffectiveEntries(exec, options.env);
  return resolveAlertRuleBindings(options.sourceId, options.bindings, entries, options.env);
};

export async function readHertzBeatEventStatus(pool: Pool, sourceId: string, now?: number): Promise<HertzBeatEventSyncStatus> {
  const { upstreamStatus, lastSuccessAt, lastCompleteAt, scanStatus } = await readHertzBeatSyncObservation(pool, sourceId, now);
  return { upstreamStatus, lastSuccessAt, lastCompleteAt, scanStatus };
}

export async function readHertzBeatSyncObservation(pool: Pool, sourceId: string, now?: number) {
  const [rows] = await pool.execute<Checkpoint[]>('SELECT * FROM hertzbeat_alert_sync WHERE source_id = ?', [sourceId]);
  const observedAt = now ?? Date.now();
  const lastSuccessAt = rows.length === lanes.length && rows.every(row => row.last_success_ms !== null)
    ? Math.min(...rows.map(row => Number(row.last_success_ms))) : null;
  const lastCompleteAt = rows.length === lanes.length && rows.every(row => row.last_complete_ms !== null)
    ? Math.min(...rows.map(row => Number(row.last_complete_ms))) : null;
  const completeFresh = lastCompleteAt !== null && observedAt - lastCompleteAt <= 30 * 60_000;
  let upstreamStatus: HertzBeatEventSyncStatus['upstreamStatus'] = 'fresh';
  let scanStatus: 'complete' | 'incomplete' | 'unavailable' = completeFresh ? 'complete' : 'incomplete';
  if (rows.length !== lanes.length || rows.some(row => row.last_failure_ms !== null
    && (row.last_success_ms === null || Number(row.last_failure_ms) >= Number(row.last_success_ms)))) {
    upstreamStatus = 'unavailable';
    scanStatus = 'unavailable';
  } else if (lastSuccessAt === null || observedAt - lastSuccessAt > staleMs || !completeFresh) {
    upstreamStatus = 'stale';
  }
  const lastCheckedAt = Math.max(0, ...rows.flatMap(row => [Number(row.last_failure_ms), Number(row.last_success_ms)]));
  return { upstreamStatus, lastSuccessAt, lastCompleteAt, scanStatus, lastCheckedAt: lastCheckedAt || null, observedAt };
}

const MAX_TIER2_APP_BACKFILL_PER_POLL = 20;
const MAX_TIER2_TARGET_CACHE_ENTRIES = 200;

async function upsertAlert(connection: PoolConnection, sourceId: string, generation: number,
  time: number, alert: SourceAlert, rule: AlertRuleBinding | undefined,
  resolvedMonitorId: number | null, resolvedApp: string | null) {
  const invalidMetadata = (alert.monitorLabel !== null && alert.monitorId === null)
    || (alert.appLabel !== null && alert.app === null) ? 1 : 0;
  await connection.execute(`UPDATE hertzbeat_alert_occurrences SET verification_pending = TRUE
    WHERE source_id = ? AND upstream_id = ? AND started_ms < ? AND ended_ms IS NULL AND verification_pending = FALSE`,
  [sourceId, alert.upstreamId, alert.startedAt]);
  await connection.execute(`INSERT INTO hertzbeat_alert_occurrences
    (source_id, upstream_id, started_ms, fingerprint_hash, active_ms, ended_ms, source_status, severity,
      rule_id, monitor_id, app, alert_name, binding_key, dimension_key, checked_ms, seen_generation, verification_pending)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) AS incoming
    ON DUPLICATE KEY UPDATE
      verification_pending = CASE
        WHEN ? = 1
          OR hertzbeat_alert_occurrences.fingerprint_hash <> incoming.fingerprint_hash
          OR NOT (hertzbeat_alert_occurrences.rule_id <=> incoming.rule_id)
          OR (hertzbeat_alert_occurrences.binding_key IS NULL
            AND hertzbeat_alert_occurrences.monitor_id IS NOT NULL
            AND NOT (hertzbeat_alert_occurrences.monitor_id <=> incoming.monitor_id))
          OR (hertzbeat_alert_occurrences.monitor_id IS NOT NULL
            AND incoming.monitor_id IS NOT NULL
            AND hertzbeat_alert_occurrences.monitor_id <> incoming.monitor_id)
          OR (hertzbeat_alert_occurrences.app IS NOT NULL
            AND incoming.app IS NOT NULL
            AND hertzbeat_alert_occurrences.app <> incoming.app)
          OR (hertzbeat_alert_occurrences.verification_pending = ${alertAssociationBlocked}
            AND hertzbeat_alert_occurrences.binding_key IS NULL
            AND (hertzbeat_alert_occurrences.monitor_id IS NULL
              OR hertzbeat_alert_occurrences.app IS NULL
              OR incoming.monitor_id IS NULL
              OR incoming.app IS NULL))
          OR (hertzbeat_alert_occurrences.binding_key IS NOT NULL
            AND (NOT (hertzbeat_alert_occurrences.binding_key <=> incoming.binding_key)
              OR NOT (hertzbeat_alert_occurrences.dimension_key <=> incoming.dimension_key)))
        THEN ${alertAssociationBlocked} ELSE FALSE END,
      active_ms = IF(hertzbeat_alert_occurrences.verification_pending = FALSE,
        COALESCE(GREATEST(hertzbeat_alert_occurrences.active_ms, incoming.active_ms),
          hertzbeat_alert_occurrences.active_ms, incoming.active_ms), hertzbeat_alert_occurrences.active_ms),
      source_status = IF(hertzbeat_alert_occurrences.verification_pending = FALSE AND hertzbeat_alert_occurrences.ended_ms IS NULL,
        incoming.source_status, hertzbeat_alert_occurrences.source_status),
      ended_ms = IF(hertzbeat_alert_occurrences.verification_pending = FALSE, COALESCE(hertzbeat_alert_occurrences.ended_ms, incoming.ended_ms),
        hertzbeat_alert_occurrences.ended_ms),
      monitor_id = IF(hertzbeat_alert_occurrences.verification_pending = FALSE,
        COALESCE(hertzbeat_alert_occurrences.monitor_id, incoming.monitor_id),
        hertzbeat_alert_occurrences.monitor_id),
      app = IF(hertzbeat_alert_occurrences.verification_pending = FALSE,
        COALESCE(hertzbeat_alert_occurrences.app, incoming.app),
        hertzbeat_alert_occurrences.app),
      alert_name = IF(hertzbeat_alert_occurrences.verification_pending = FALSE,
        COALESCE(hertzbeat_alert_occurrences.alert_name, incoming.alert_name),
        hertzbeat_alert_occurrences.alert_name),
      dimension_key = IF(hertzbeat_alert_occurrences.verification_pending = FALSE AND hertzbeat_alert_occurrences.binding_key IS NULL,
        incoming.dimension_key, hertzbeat_alert_occurrences.dimension_key),
      binding_key = IF(hertzbeat_alert_occurrences.verification_pending = FALSE, COALESCE(hertzbeat_alert_occurrences.binding_key, incoming.binding_key),
        hertzbeat_alert_occurrences.binding_key),
      checked_ms = GREATEST(hertzbeat_alert_occurrences.checked_ms, incoming.checked_ms),
      seen_generation = GREATEST(hertzbeat_alert_occurrences.seen_generation, incoming.seen_generation)`,
  [sourceId, alert.upstreamId, alert.startedAt, digest(alert.fingerprint), alert.activeAt, alert.endedAt,
    alert.sourceStatus, alert.severity, alert.ruleId, resolvedMonitorId, resolvedApp, alert.alertName,
    rule?.key ?? null, alertDimensionKey(alert, rule), time, generation, invalidMetadata ? alertAssociationBlocked : 0,
    invalidMetadata]);
}

async function upsertGroup(connection: PoolConnection, sourceId: string, generation: number, time: number, group: SourceGroup) {
  await connection.execute(`INSERT INTO hertzbeat_alert_groups
    (source_id, upstream_id, checked_ms, seen_generation) VALUES (?, ?, ?, ?) AS incoming
    ON DUPLICATE KEY UPDATE checked_ms = incoming.checked_ms, seen_generation = incoming.seen_generation, verification_pending = FALSE`,
  [sourceId, group.upstreamId, time, generation]);
  const [[row]] = await connection.execute<RowDataPacket[]>('SELECT id FROM hertzbeat_alert_groups WHERE source_id = ? AND upstream_id = ?', [sourceId, group.upstreamId]);
  await connection.execute('DELETE FROM hertzbeat_alert_group_members WHERE group_id = ?', [row.id]);
  if (!group.members.length) return;
  await connection.execute(`INSERT INTO hertzbeat_alert_group_members
    (group_id, upstream_id, started_ms, fingerprint_hash) VALUES ${group.members.map(() => '(?, ?, ?, ?)').join(',')}`,
  group.members.flatMap(member => [row.id, member.upstreamId, member.startedAt, digest(member.fingerprint)]));
}

function requirePool(options: HertzBeatEventOptions): Pool {
  const pool = options.pool();
  if (!pool) throw new Error('HERTZBEAT_EVENT_STORE_UNAVAILABLE');
  return pool;
}

export function createHertzBeatEventSync(options: HertzBeatEventOptions) {
  const { sourceId, reader, signal } = options;
  const now = options.now ?? Date.now;
  const metricReader = createHertzBeatMetricReader(reader);
  let running: Promise<HertzBeatEventSyncStatus> | undefined;
  const tailProgressPage = options.tailProgressPage ?? new Map<EventKind, number>();

  async function poll(): Promise<HertzBeatEventSyncStatus> {
    signal?.throwIfAborted();
    const pool = requirePool(options);
    const rules = await configuredRules(options);
    const monitors = new Map<number, Promise<boolean>>();
    const nativeRules = new Map<string, Promise<boolean>>();
    const monitorApps = new Map<number, Promise<string | null>>();
    const tier2Targets = new Map<string, Promise<Tier2AlertTarget | null>>();
    const knownBindingApps = new Map<number, string>();
    for (const binding of options.bindings) {
      knownBindingApps.set(binding.monitorId, binding.app);
    }
    for (const rule of rules) {
      knownBindingApps.set(rule.binding.monitorId, rule.binding.app);
    }
    const excludedMonitorIds = new Set<number>(knownBindingApps.keys());
    const configuredRuleIds = new Set<number>(rules.map((r) => r.ruleId));

    async function resolveAlertApp(alert: SourceAlert, rule: AlertRuleBinding | undefined): Promise<string | null> {
      if (alert.app) return alert.app;
      // Do not silently backfill over an explicitly present but malformed __app__ label.
      if (alert.appLabel !== null) return null;
      if (rule) return rule.binding.app;
      if (!alert.monitorId) return null;
      const knownApp = knownBindingApps.get(alert.monitorId);
      if (knownApp) return knownApp;
      if (!options.resolveMonitorApp) return null;
      let lookup = monitorApps.get(alert.monitorId);
      if (!lookup) {
        if (monitorApps.size >= MAX_TIER2_APP_BACKFILL_PER_POLL) return null;
        lookup = options.resolveMonitorApp(alert.monitorId)
          .then((value) => {
            const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
            return normalized && isSafeHertzBeatAppName(normalized) ? normalized : null;
          })
          .catch(() => null);
        monitorApps.set(alert.monitorId, lookup);
      }
      return lookup;
    }

    async function resolveAlertMetadata(
      alert: SourceAlert,
      rule: AlertRuleBinding | undefined,
    ): Promise<{ monitorId: number | null; app: string | null }> {
      // If __monitor_id__ is explicitly present (valid or malformed), or a configured rule matched,
      // never override with rule-based Tier 2 target resolution.
      if (alert.monitorLabel !== null || rule) {
        const app = await resolveAlertApp(alert, rule);
        return { monitorId: alert.monitorId, app };
      }
      // Do not resolve over an explicitly present but malformed __app__ label.
      if (alert.appLabel !== null && alert.app === null) {
        return { monitorId: null, app: null };
      }
      const normalizedInstance = typeof alert.instance === 'string' ? alert.instance.trim().toLowerCase() : '';
      if (
        alert.ruleId !== null
        && normalizedInstance
        && !(alert.app !== null && ALLOWED_HERTZBEAT_APP_SET.has(alert.app))
        && !configuredRuleIds.has(alert.ruleId)
        && options.resolveTier2Target
      ) {
        // Key strictly by (ruleId, normalizedInstance) and pass app: null so one alert's
        // conflicting __app__ can neither poison the cache nor bypass per-alert app checks.
        const key = `${alert.ruleId}|${normalizedInstance}`;
        let lookup = tier2Targets.get(key);
        if (!lookup && tier2Targets.size < MAX_TIER2_TARGET_CACHE_ENTRIES) {
          lookup = options.resolveTier2Target(
            { ruleId: alert.ruleId, instance: alert.instance, app: null },
            excludedMonitorIds,
          )
            .then((resolved) => {
              if (!resolved) return null;
              const { monitorId } = resolved;
              const normalizedApp = typeof resolved.app === 'string' ? resolved.app.trim().toLowerCase() : '';
              if (
                typeof monitorId !== 'number'
                || !Number.isSafeInteger(monitorId)
                || monitorId <= 0
                || !normalizedApp
                || !isSafeHertzBeatAppName(normalizedApp)
                || ALLOWED_HERTZBEAT_APP_SET.has(normalizedApp)
                || knownBindingApps.has(monitorId)
              ) {
                return null;
              }
              return { monitorId, app: normalizedApp };
            })
            .catch(() => null);
          tier2Targets.set(key, lookup);
        }
        if (lookup) {
          const resolved = await lookup;
          if (resolved && (alert.app === null || alert.app === resolved.app)) {
            return resolved;
          }
        }
      }
      const app = await resolveAlertApp(alert, undefined);
      return { monitorId: null, app };
    }
    async function verifiedRule(alert: SourceAlert) {
      signal?.throwIfAborted();
      const rule = matchAlertRule(alert, rules);
      if (!rule) return;
      const binding = rule.binding;
      let verified = monitors.get(binding.monitorId);
      if (!verified) {
        // The restricted platform rule check also verifies the exact probe task and endpoint.
        verified = binding.resourceKind === 'platform' ? Promise.resolve(true) : Promise.all([
          metricReader.assertBoundMonitor(binding), metricReader.assertExclusiveHistoryKey(binding),
        ]).then(() => true, () => false);
        monitors.set(binding.monitorId, verified);
      }
      const ruleKey = rule.key.toString('hex');
      let verifiedRule = nativeRules.get(ruleKey);
      if (!verifiedRule) {
        verifiedRule = assertAlertRule(reader, rule).then(() => true, () => false);
        nativeRules.set(ruleKey, verifiedRule);
      }
      const [monitorOk, ruleOk] = await Promise.all([verified, verifiedRule]);
      if (monitorOk && ruleOk) return rule;
    }
    async function read(lane: EventKind, page: number, recent = false, status?: 'firing' | 'resolved'): Promise<Page> {
      signal?.throwIfAborted();
      const query = {
        page,
        pageSize: eventPageSize,
        ...(recent ? { sort: 'recent' as const } : {}),
        ...(status ? { status } : {}),
      };
      return lane === 'alert'
        ? parseEventPage('alert', await reader.read('alerts', query), page, now(), recent)
        : parseEventPage('group', await reader.read('groups', query), page, now(), recent);
    }

    async function upsertTailProgress(lane: EventKind, head: Page, fallbackPage: number): Promise<void> {
      if (head.last || head.count <= eventPageSize) {
        tailProgressPage.delete(lane);
        return;
      }
      const lastPage = Math.min(maxEventPage, Math.ceil(head.count / eventPageSize) - 1);
      if (lastPage < 1) return;
      const candidate = tailProgressPage.get(lane) ?? Math.max(1, fallbackPage);
      const targetPage = candidate > lastPage ? 1 : candidate;
      let pageData: Page | undefined;
      try {
        pageData = await read(lane, targetPage);
      } catch {
        signal?.throwIfAborted();
        return;
      }
      const nextTail = targetPage >= lastPage ? 1 : targetPage + 1;
      tailProgressPage.set(lane, nextTail);
      if (!pageData.items.length) return;
      const receipts = await Promise.all(pageData.items.map(async item => {
        if (!('sourceStatus' in item)) {
          return { item, rule: undefined, monitorId: null as number | null, app: null as string | null };
        }
        const rule = await verifiedRule(item);
        const { monitorId, app } = await resolveAlertMetadata(item, rule);
        return { item, rule, monitorId, app };
      }));
      signal?.throwIfAborted();
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const [[locked]] = await connection.execute<Checkpoint[]>(
          'SELECT * FROM hertzbeat_alert_sync WHERE source_id = ? AND lane = ? FOR UPDATE',
          [sourceId, lane],
        );
        if (!locked) {
          await connection.rollback();
          return;
        }
        const checkedAt = now();
        const gen = Number(locked.generation);
        for (const { item, rule, monitorId, app } of receipts) {
          signal?.throwIfAborted();
          if ('sourceStatus' in item) await upsertAlert(connection, sourceId, gen, checkedAt, item, rule, monitorId, app);
          else await upsertGroup(connection, sourceId, gen, checkedAt, item);
        }
        await connection.commit();
      } catch (error) {
        await connection.rollback().catch(() => undefined);
        throw error;
      } finally {
        connection.release();
      }
    }

    async function persist(lane: EventKind, current: Cursor, next: Cursor, page: Page,
      completion: 'complete' | 'restart' | 'keep' = 'keep'): Promise<Cursor | null> {
      signal?.throwIfAborted();
      const receipts = await Promise.all(page.items.map(async item => {
        if (!('sourceStatus' in item)) {
          return { item, rule: undefined, monitorId: null as number | null, app: null as string | null };
        }
        const rule = await verifiedRule(item);
        const { monitorId, app } = await resolveAlertMetadata(item, rule);
        return { item, rule, monitorId, app };
      }));
      signal?.throwIfAborted();
      const connection = await pool.getConnection();
      try {
        signal?.throwIfAborted();
        await connection.beginTransaction();
        const [[locked]] = await connection.execute<Checkpoint[]>('SELECT * FROM hertzbeat_alert_sync WHERE source_id = ? AND lane = ? FOR UPDATE', [sourceId, lane]);
        if (Number(locked.generation) !== current.generation || Number(locked.next_page) !== current.next_page) {
          await connection.rollback();
          return null;
        }
        const checkedAt = now();
        const observedGeneration = completion === 'restart' ? next.generation : current.generation;
        for (const { item, rule, monitorId, app } of receipts) {
          signal?.throwIfAborted();
          if ('sourceStatus' in item) await upsertAlert(connection, sourceId, observedGeneration, checkedAt, item, rule, monitorId, app);
          else await upsertGroup(connection, sourceId, observedGeneration, checkedAt, item);
        }
        if (completion === 'complete') {
          signal?.throwIfAborted();
          const unfinished = lane === 'alert' ? ' AND ended_ms IS NULL' : '';
          await connection.execute(`UPDATE ${table[lane]} SET verification_pending = TRUE
            WHERE source_id = ? AND seen_generation < ? AND verification_pending = FALSE${unfinished}`, [sourceId, current.generation]);
        }
        signal?.throwIfAborted();
        await connection.execute(`UPDATE hertzbeat_alert_sync
          SET generation = ?, next_page = ?, head_hash = ?, prior_page_hash = ?, source_total = ?, last_success_ms = ?,
            last_complete_ms = CASE ? WHEN 'complete' THEN ? WHEN 'restart' THEN NULL ELSE last_complete_ms END,
            last_failure_ms = NULL WHERE source_id = ? AND lane = ?`,
        [next.generation, next.next_page, next.head_hash, next.prior_page_hash, next.source_total, checkedAt,
          completion, checkedAt, sourceId, lane]);
        signal?.throwIfAborted();
        await connection.commit();
        return next;
      } catch (error) {
        await connection.rollback().catch(() => undefined);
        throw error;
      } finally {
        connection.release();
      }
    }

    const reset = (cursor: Cursor): Cursor =>
      ({ generation: cursor.generation + 1, next_page: 0, head_hash: null, prior_page_hash: null, source_total: null });
    const anchor = (cursor: Cursor, head: Page): Cursor =>
      ({ ...cursor, next_page: 1, head_hash: head.idsHash, prior_page_hash: head.idsHash, source_total: head.count });

    async function sweep(lane: EventKind, checkpoint: Checkpoint) {
      let cursor: Cursor = { ...checkpoint, generation: Number(checkpoint.generation), next_page: Number(checkpoint.next_page) };
      const head = await read(lane, 0);
      const refreshHotAndFiring = async (currentCursor: Cursor) => {
        let recent: Page | undefined;
        try { recent = await read(lane, 0, true); } catch { signal?.throwIfAborted(); }
        if (recent && !await persist(lane, currentCursor, currentCursor, recent)) return false;
        if (lane === 'alert') {
          // Read up to 3 pages of currently firing alerts so active incidents beyond page 0 are not starved.
          for (let firingPage = 0; firingPage < 3; firingPage++) {
            let firing: Page | undefined;
            try { firing = await read('alert', firingPage, false, 'firing'); } catch { signal?.throwIfAborted(); break; }
            if (!firing || !firing.items.length) break;
            if (!await persist(lane, currentCursor, currentCursor, firing)) return false;
            if (firing.last) break;
          }
        }
        return true;
      };

      if (cursor.next_page > 0 && (!cursor.head_hash?.equals(head.idsHash) || Number(cursor.source_total) !== head.count)) {
        // IDENTITY rows advance at the head. A same-count insertion/deletion
        // still changes the head, and deletion anywhere changes totalElements.
        // Restart coverage proof honestly (last_complete_ms = NULL), while also
        // refreshing recent/firing alerts AND advancing bounded tail progress so
        // continuous head churn cannot starve either hot or tail occurrences.
        const restarted = await persist(lane, cursor, anchor(reset(cursor), head), head, 'restart');
        if (restarted && !head.last) {
          await refreshHotAndFiring(restarted);
        }
        await upsertTailProgress(lane, head, cursor.next_page);
        return;
      }
      if (cursor.next_page > 0 && !head.last) {
        // The hot page provides ordinary observations, never coverage proof.
        if (!await refreshHotAndFiring(cursor)) return;
      }
      if (head.last) {
        const confirmed = await read(lane, 0);
        if (!samePage(head, confirmed)) {
          await persist(lane, cursor, anchor(reset(cursor), confirmed), confirmed, 'restart');
          return;
        }
        await persist(lane, cursor, reset(cursor), confirmed, 'complete');
        return;
      }

      const storedHead = await persist(lane, cursor, cursor.next_page ? cursor : anchor(cursor, head), head);
      if (!storedHead) return;
      cursor = storedHead;
      const page = cursor.next_page;
      if (page > maxEventPage) throw new Error('HERTZBEAT_EVENT_SCAN_LIMIT');
      const previous = page === 1 ? head : await read(lane, page - 1);
      if (previous.count !== head.count || !cursor.prior_page_hash?.equals(previous.idsHash)) {
        await persist(lane, cursor, reset(cursor), head, 'restart');
        return;
      }
      const next = await read(lane, page);
      if (next.count !== head.count || previous.lastId === null || next.firstId === null || next.firstId >= previous.lastId) {
        await persist(lane, cursor, reset(cursor), head, 'restart');
        return;
      }
      if (!next.last) {
        await persist(lane, cursor, { ...cursor, next_page: page + 1, prior_page_hash: next.idsHash }, next);
        return;
      }
      const confirmed = await read(lane, 0);
      if (!samePage(head, confirmed)) {
        await persist(lane, cursor, anchor(reset(cursor), confirmed), confirmed, 'restart');
        return;
      }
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
        // Checkpoints and the last successful observation survive read failures.
        await pool.execute('UPDATE hertzbeat_alert_sync SET last_failure_ms = ? WHERE source_id = ? AND lane = ?', [now(), sourceId, lane]);
      }
    }
    signal?.throwIfAborted();
    const observation = await readHertzBeatSyncObservation(pool, sourceId, now());
    if (options.incidentTracker) {
      try {
        await options.incidentTracker.recordSyncTick(pool, {
          sourceId,
          sourceKey: options.sourceKey,
          observedAt: observation.observedAt,
          lanes: laneOutcomes,
          observation,
          probeWarehouse: options.probeWarehouse,
          signal,
        });
      } catch {
        signal?.throwIfAborted();
        console.warn('[HertzBeat] HERTZBEAT_INCIDENT_RECORD_FAILED');
      }
    }
    return {
      upstreamStatus: observation.upstreamStatus,
      lastSuccessAt: observation.lastSuccessAt,
      lastCompleteAt: observation.lastCompleteAt,
      scanStatus: observation.scanStatus,
    };
  }
  return {
    run(): Promise<HertzBeatEventSyncStatus> {
      running ??= poll().finally(() => { running = undefined; });
      return running;
    },
  };
}

export interface DynamicHertzBeatEventSyncLifecycle {
  incidentTracker?: HertzBeatIntegrationIncidentTracker;
  pool?: () => Pool | null;
  inspectConfigState?: () => Promise<'enabled' | 'disabled' | 'unusable' | 'absent' | 'error'>;
  readUnusableSourceId?: () => Promise<string | null>;
  now?: () => number;
}

/**
 * Wraps createHertzBeatEventSync with a per-tick dynamic resolver so enabling
 * or rotating HertzBeat config/sourceId takes effect without restarting.
 * Recreating the inner sync on sourceId change automatically clears tailProgressPage.
 */
export function createDynamicHertzBeatEventSync(
  resolveOptions: () => Promise<HertzBeatEventOptions | undefined>,
  signal?: AbortSignal,
  lifecycle?: DynamicHertzBeatEventSyncLifecycle,
) {
  let activeSourceKey: string | null = null;
  const tailProgressPage = new Map<EventKind, number>();
  let running: Promise<HertzBeatEventSyncStatus | null> | undefined;

  async function pollOnce(): Promise<HertzBeatEventSyncStatus | null> {
    signal?.throwIfAborted();
    const resolved = await resolveOptions();
    if (!resolved) {
      activeSourceKey = null;
      tailProgressPage.clear();
      if (lifecycle?.incidentTracker && lifecycle.pool) {
        const pool = lifecycle.pool();
        if (pool) {
          try {
            const configState = lifecycle.inspectConfigState
              ? await lifecycle.inspectConfigState()
              : 'disabled';
            const observedAt = (lifecycle.now ?? Date.now)();
            if (configState === 'disabled' || configState === 'absent') {
              await lifecycle.incidentTracker.reconcileLifecycle(pool, { kind: 'disabled' }, observedAt);
            } else if (configState === 'unusable') {
              const sourceId = (await lifecycle.readUnusableSourceId?.()) ?? 'default';
              await lifecycle.incidentTracker.reconcileLifecycle(pool, { kind: 'unusable', sourceId }, observedAt);
            }
          } catch {
            signal?.throwIfAborted();
            console.warn('[HertzBeat] HERTZBEAT_INCIDENT_LIFECYCLE_FAILED');
          }
        }
      }
      return null;
    }
    const nextKey = resolved.sourceKey ?? resolved.sourceId;
    if (activeSourceKey !== nextKey) {
      activeSourceKey = nextKey;
      tailProgressPage.clear();
    }
    // Preserve tailProgressPage across ticks while sourceId is unchanged,
    // while picking up the latest reader and dynamic bindings on each tick.
    const sync = createHertzBeatEventSync({
      ...resolved,
      signal: resolved.signal ?? signal,
      tailProgressPage,
      incidentTracker: resolved.incidentTracker ?? lifecycle?.incidentTracker,
    });
    return sync.run();
  }

  return {
    run(): Promise<HertzBeatEventSyncStatus | null> {
      running ??= pollOnce().finally(() => { running = undefined; });
      return running;
    },
  };
}
