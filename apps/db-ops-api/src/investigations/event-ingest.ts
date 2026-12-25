import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { OutboxService, type TransactionConnection, type TransactionPool } from '../workflows/outbox-service.js';
import { InvestigationAuthorization } from './authorization.js';
import { InvestigationSessionBridge } from './session-bridge.js';
import { InvestigationStoreError, type AdmissionInvestigation } from './store.js';
import { MysqlInvestigationBudgetLedger, type BudgetSuppression } from './budget-ledger.js';
import { validateOperationalEvent, type OperationalEvent } from './contracts.js';
import { resolveInvestigationProfile } from './profiles.js';
import { EventIngestError, freezeTriggerBinding, legacyTriggerPolicyHash, normalizeEvent, policyExclusion,
  scopeSupported, stableHash, triggerIdentity, type EventInput, type TriggerBinding, type TriggerSuppression } from './trigger-policy.js';

export interface EventReceipt {
  eventId: string; duplicate: boolean; disposition: 'accepted' | 'linked' | 'suppressed';
  suppressionReason: TriggerSuppression | BudgetSuppression | null;
  investigationId: string | null; requestId: string | null; previousInvestigationId: string | null;
}
export interface StoredOperationalEvent extends EventReceipt {
  envelope: OperationalEvent; classification: Pick<EventInput, 'stableErrorCode' | 'callsite' | 'httpStatus'>;
}

const sqlTime = (v: string) => v.replace('T', ' ').replace('Z', '');
const parse = <T>(v: T | string): T => typeof v === 'string' ? JSON.parse(v) : v;
const rows = async (c: Pick<TransactionConnection, 'execute'>, sql: string, values: unknown[] = []): Promise<RowDataPacket[]> =>
  (await c.execute(sql, values) as [RowDataPacket[], unknown])[0];
const receipt = (row: RowDataPacket, duplicate = false): EventReceipt => ({
  eventId: row.id, duplicate, disposition: row.disposition, suppressionReason: row.suppression_reason,
  investigationId: row.investigation_id, requestId: row.request_id, previousInvestigationId: row.previous_investigation_id,
});

export class MysqlOperationalEventIngest {
  private readonly binding: TriggerBinding;
  private readonly admissionContext?: import('./store.js').InvestigationCreate['context'];

  constructor(private readonly poolProvider: () => Pool | null, binding: TriggerBinding,
    private readonly ledger: MysqlInvestigationBudgetLedger,
    private readonly authorization = new InvestigationAuthorization(),
    private readonly bridge = new InvestigationSessionBridge(poolProvider, authorization),
    admissionContext?: import('./store.js').InvestigationCreate['context']) {
    this.binding = freezeTriggerBinding(binding);
    this.admissionContext = admissionContext && structuredClone(admissionContext);
  }

  async ingest(value: EventInput, reservedConnection?: TransactionConnection): Promise<EventReceipt> {
    const input = structuredClone(value);
    normalizeEvent(input, this.binding, randomUUID(), new Date().toISOString());
    const pool = this.poolProvider();
    if (!pool) throw new EventIngestError('EVENT_STORE_UNAVAILABLE');
    for (let attempt = 0; ; attempt++) {
      try {
        const outbox = new OutboxService(pool as unknown as TransactionPool);
        const tx = reservedConnection ? outbox.transactionOnConnection.bind(outbox, reservedConnection) : outbox.transaction.bind(outbox);
        return await tx(async (c, append) => {
          const [clock] = await rows(c, "SELECT DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%dT%H:%i:%s.%fZ') AS now");
          const now = new Date(clock.now).toISOString();
          const event = normalizeEvent(input, this.binding, randomUUID(), now);
          const { scopeHash, fingerprint, policyHash } = triggerIdentity(event, this.binding), triggerKey = fingerprint;
          const commandHash = stableHash(this.admissionContext ? { input, context: this.admissionContext } : input);
          const { stableErrorCode, callsite, httpStatus, ...envelope } = event;
          const classification = { stableErrorCode, callsite, ...(httpStatus === undefined ? {} : { httpStatus }) };
          await c.execute(`INSERT INTO operational_events (id, source, source_event_id, command_hash, envelope, classification, occurred_at, received_at, fingerprint, trigger_key)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE id = id`,
            [event.id, event.source, event.sourceEventId, commandHash, JSON.stringify(envelope), JSON.stringify(classification), sqlTime(event.occurredAt), sqlTime(now), fingerprint, triggerKey]);
          const [stored] = await rows(c, 'SELECT * FROM operational_events WHERE source = ? AND source_event_id = ? FOR UPDATE', [event.source, event.sourceEventId]);
          if (stored.command_hash !== commandHash) throw new EventIngestError('EVENT_DELIVERY_CONFLICT');
          if (stored.id !== event.id) {
            if (stored.investigation_id) await this.authorization.authorize(c, this.binding.policy.actor, await this.authorization.load(c, stored.investigation_id), 'content');
            return receipt(stored, true);
          }
          const p = this.binding.policy;
          await c.execute(`INSERT INTO investigation_trigger_keys (trigger_key, policy_id, policy_version, scope_hash, fingerprint, policy_hash, window_started_at, last_seen)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE trigger_key = trigger_key`,
            [triggerKey, p.id, p.version, scopeHash, fingerprint, policyHash, sqlTime(now), sqlTime(now)]);
          const [agg] = await rows(c, `SELECT *, DATE_FORMAT(window_started_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS window_time FROM investigation_trigger_keys WHERE trigger_key = ? FOR UPDATE`, [triggerKey]);
          if ((agg.token_policy_hash ?? agg.policy_hash) !== policyHash) {
            if (agg.token_policy_hash != null || !(await this.matchesLegacyTriggerPolicy(c, agg))) throw new EventIngestError('TRIGGER_POLICY_CONFLICT');
            await c.execute('UPDATE investigation_trigger_keys SET token_policy_hash = ? WHERE trigger_key = ?', [policyHash, triggerKey]);
          }
          const exclusion = policyExclusion(event, this.binding);
          const reset = Date.parse(now) - Date.parse(agg.window_time) >= p.windowMs;
          const windowCount = (reset ? 0 : Number(agg.window_count)) + (exclusion ? 0 : 1);
          await c.execute(`UPDATE investigation_trigger_keys SET event_count = event_count + 1, window_count = ?, window_started_at = ?, last_seen = GREATEST(last_seen, ?) WHERE trigger_key = ?`,
            [windowCount, reset ? sqlTime(now) : sqlTime(new Date(agg.window_time).toISOString()), sqlTime(now), triggerKey]);
          let investigationId: string | null = null, requestId: string | null = null, previousId: string | null = null;
          const outcome = async (disposition: EventReceipt['disposition'], reason: EventReceipt['suppressionReason']) => {
            await c.execute(`UPDATE operational_events SET disposition = ?, suppression_reason = ?, investigation_id = ?, request_id = ?, previous_investigation_id = ? WHERE id = ?`,
              [disposition, reason, investigationId, requestId, previousId, event.id]);
            if (investigationId) await c.execute('INSERT INTO investigation_event_links (investigation_id, event_id) VALUES (?, ?)', [investigationId, event.id]);
            return { eventId: event.id, duplicate: false, disposition, suppressionReason: reason, investigationId, requestId, previousInvestigationId: previousId };
          };
          if (exclusion) return outcome('suppressed', exclusion);
          const control = c as TransactionConnection & Pick<PoolConnection, 'query'>;
          await control.query('SAVEPOINT event_admission');
          try {
            await this.authorizeSubject(c, event);
            if (agg.active_investigation_id) {
              const [bindingRow] = await rows(c, 'SELECT session_id FROM investigations WHERE id = ?', [agg.active_investigation_id]);
              if (!bindingRow) throw new EventIngestError('EVENT_STORE_UNAVAILABLE');
              await c.execute('SELECT id FROM chat_sessions WHERE session_id = ? FOR UPDATE', [bindingRow.session_id]);
              await c.execute('SELECT id FROM investigations WHERE id = ? FOR UPDATE', [agg.active_investigation_id]);
              const inv = await this.authorization.load(c, agg.active_investigation_id);
              await this.authorization.authorize(c, p.actor, inv, 'continue');
              if (['open', 'waiting'].includes(inv.lifecycle)) { investigationId = inv.id; requestId = agg.first_request_id; return outcome('linked', 'OPEN_INVESTIGATION'); }
              previousId = inv.id;
            }
            if (windowCount < p.threshold && !(p.criticalSingle && event.severity === 'critical')) return outcome('suppressed', 'BELOW_THRESHOLD');
            await this.ledger.prepareDomainInTransaction(c, p.domain);
            const resourceKeys = p.resources.length ? p.resources.map(ref => `${ref.type}:${ref.id}`).sort() : [`platform:${stableHash(p.component)}`];
            for (const resource of resourceKeys) {
              await c.execute(`INSERT INTO investigation_trigger_cooldowns (domain_key, resource_key, cooldown_until) VALUES (?, ?, '1970-01-01 00:00:00') ON DUPLICATE KEY UPDATE resource_key = resource_key`, [p.domain, resource]);
              const [cd] = await rows(c, `SELECT cooldown_until > ? AS blocked FROM investigation_trigger_cooldowns WHERE domain_key = ? AND resource_key = ? FOR UPDATE`, [sqlTime(now), p.domain, resource]);
              if (Number(cd.blocked) > 0) return outcome('suppressed', 'COOLDOWN');
            }
            await control.query('SAVEPOINT event_admission');
            const key = `event:${event.id}`;
            const created = await this.bridge.createOnConnection(p.actor, c, append,
              { idempotencyKey: key, title: event.summary.slice(0, 200), goal: '只读调查持久事件，引用事实并说明证据缺口。',
                profileId: p.profileId, profileVersion: p.profileVersion, resources: p.resources,
                context: this.admissionContext ?? { subject: event.subject, from: event.occurredAt, to: now } },
              { idempotencyKey: key, message: `事件 ${event.id}：${event.summary}`.slice(0, 2_000) });
            if (!created.acceptance) throw new EventIngestError('EVENT_STORE_UNAVAILABLE');
            const budget = await this.ledger.reserveExecutionInTransaction(c,
              { requestId: created.acceptance.requestId, domain: p.domain, mode: 'automatic', profile: resolveInvestigationProfile(p.profileId, p.profileVersion), reserveTokens: p.reserveTokens });
            if (budget.accepted === false) { await control.query('ROLLBACK TO SAVEPOINT event_admission'); return outcome('suppressed', budget.reason); }
            investigationId = created.investigation.id; requestId = created.acceptance.requestId;
            const until = sqlTime(new Date(Date.parse(now) + p.cooldownMs).toISOString());
            for (const resource of resourceKeys) await c.execute('UPDATE investigation_trigger_cooldowns SET cooldown_until = ? WHERE domain_key = ? AND resource_key = ?', [until, p.domain, resource]);
            await c.execute('UPDATE investigation_trigger_keys SET active_investigation_id = ?, first_request_id = ? WHERE trigger_key = ?', [investigationId, requestId, triggerKey]);
            return outcome('accepted', null);
          } catch (error) {
            if (error instanceof InvestigationStoreError && ['INVESTIGATION_NOT_FOUND', 'INVESTIGATION_OPERATION_FORBIDDEN'].includes(error.code)) {
              await control.query('ROLLBACK TO SAVEPOINT event_admission');
              investigationId = requestId = previousId = null;
              return outcome('suppressed', 'AUTHORITY_DENIED');
            }
            throw error;
          }
        });
      } catch (error) {
        if ((error as { code?: string }).code === 'ER_LOCK_DEADLOCK' && attempt < 3) continue;
        throw error;
      }
    }
  }

  private async matchesLegacyTriggerPolicy(c: TransactionConnection, agg: RowDataPacket): Promise<boolean> {
    const pos = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
    const nonNeg = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
    if (agg.first_request_id) {
      const [ledger] = await rows(c, 'SELECT reservation_snapshot FROM investigation_budget_ledger WHERE request_id = ? AND operation_id = ? LIMIT 1', [agg.first_request_id, `request:${agg.first_request_id}`]);
      const snap = ledger?.reservation_snapshot ? parse<Record<string, unknown>>(ledger.reservation_snapshot) : undefined;
      if (snap && Object.hasOwn(snap, 'reserveCostMicros')) {
        if (!pos(snap.reserveCostMicros)) return false;
        let prices: { input: number; cachedInput: number; output: number } | undefined;
        if (snap.prices !== undefined) {
          const raw = snap.prices as Record<string, unknown>;
          if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== 3 || !nonNeg(raw.input) || !nonNeg(raw.cachedInput) || !nonNeg(raw.output)) return false;
          prices = { input: raw.input, cachedInput: raw.cachedInput, output: raw.output };
        }
        return agg.policy_hash === legacyTriggerPolicyHash(this.binding, { reserveCostMicros: snap.reserveCostMicros, ...(prices ? { prices } : {}) });
      }
    }
    const candidates = new Set<number>([1_000_000]);
    const envReserve = Number(process.env.INVESTIGATION_RESERVED_COST_MICROS);
    if (pos(envReserve)) candidates.add(envReserve);
    return [...candidates].some(reserveCostMicros => agg.policy_hash === legacyTriggerPolicyHash(this.binding, { reserveCostMicros }));
  }

  private async authorizeSubject(c: TransactionConnection, event: ReturnType<typeof normalizeEvent>) {
    const p = this.binding.policy;
    const inv: AdmissionInvestigation = {
      id: event.id, sessionId: event.id, profileId: p.profileId, profileVersion: p.profileVersion,
      scopeVersion: triggerIdentity(event, this.binding).scopeHash, lifecycle: 'open', version: 1,
      owner: { kind: 'service', id: p.actor.userId }, resources: p.resources,
    };
    await this.authorization.authorize(c, p.actor, inv, 'create');
  }

  async get(eventId: string): Promise<StoredOperationalEvent | null> {
    if (!/^[a-f0-9-]{36}$/.test(eventId)) throw new EventIngestError('EVENT_INPUT_INVALID');
    const pool = this.poolProvider();
    if (!pool) throw new EventIngestError('EVENT_STORE_UNAVAILABLE');
    return new OutboxService(pool as unknown as TransactionPool).transaction(async c => {
      const [row] = await rows(c, 'SELECT * FROM operational_events WHERE id = ? AND source = ? FOR SHARE', [eventId, this.binding.source]);
      if (!row) return null;
      const envelope = parse<OperationalEvent>(row.envelope);
      if (!validateOperationalEvent(envelope).ok) throw new EventIngestError('EVENT_STORE_UNAVAILABLE');
      const classification = parse<StoredOperationalEvent['classification']>(row.classification);
      if (!scopeSupported(envelope, this.binding)) throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
      await this.authorizeSubject(c, { ...envelope, ...classification });
      return { ...receipt(row), envelope, classification };
    });
  }
}
