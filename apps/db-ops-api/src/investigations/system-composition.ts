import { ToolRegistry, type Tool } from '@slide/agent-core';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { ActorContextService, type ActorContext } from '../auth/actor-context.js';
import { sourceManagementService } from '../platform/source-management-service.js';
import { SystemFailurePublisher, installSystemFailurePublisher } from '../platform/system-failure-publisher.js';
import { InvestigationAuthorization, freezeInvestigationCaller } from './authorization.js';
import { MysqlInvestigationBudgetLedger } from './budget-ledger.js';
import { MysqlOperationalEventIngest } from './event-ingest.js';
import { investigationBudgetConfiguration } from './session-bridge.js';
import { MysqlSystemEventBridge, type SystemComponent } from './system-event-bridge.js';
import { createSystemTools, type SystemToolOptions } from './system-tools.js';
import type { TriggerBinding } from './trigger-policy.js';

export function systemInvestigationConfiguration(env: NodeJS.ProcessEnv = process.env) {
  if (['INVESTIGATION_SYSTEM_EVENTS_ENABLED', 'INVESTIGATION_SYSTEM_AUTO_ENABLED'].some(k => env[k] !== undefined && !['true', 'false'].includes(env[k]!)))
    throw new Error('SYSTEM_CONFIGURATION_INVALID');
  const enabled = env.INVESTIGATION_SYSTEM_EVENTS_ENABLED === 'true';
  const automatic = env.INVESTIGATION_SYSTEM_AUTO_ENABLED === 'true';
  const serviceUserId = Number(env.INVESTIGATION_SYSTEM_SERVICE_USER_ID);
  if ((automatic && !enabled) || (enabled && (!Number.isSafeInteger(serviceUserId) || serviceUserId < 1))) throw new Error('SYSTEM_CONFIGURATION_INVALID');
  return Object.freeze({ enabled, automatic, serviceUserId });
}

export async function createSystemComposition(poolProvider: () => Pool | null, options: {
  configuration?: ReturnType<typeof systemInvestigationConfiguration>;
  contexts?: ActorContextService; source?: SystemToolOptions['source'];
  budget?: ReturnType<typeof investigationBudgetConfiguration>;
} = {}) {
  const config = options.configuration ?? systemInvestigationConfiguration();
  const contexts = options.contexts ?? new ActorContextService();
  const authorization = new InvestigationAuthorization(contexts);
  const budget = options.budget ?? investigationBudgetConfiguration();
  const bindings: TriggerBinding[] = [];
  if (config.enabled) {
    const pool = poolProvider();
    if (!pool) throw new Error('SYSTEM_STORE_UNAVAILABLE');
    const [rows] = await pool.execute<RowDataPacket[]>('SELECT session_version FROM users WHERE id = ?', [config.serviceUserId]);
    const actor = await contexts.loadInvestigationActorFrom({ execute: (sql, values) => pool.execute(sql, values as never) }, config.serviceUserId, 'service', Number(rows[0]?.session_version));
    if (!['chat:view', 'config:view'].every(p => actor.permissions.includes(p))) throw new Error('SYSTEM_IDENTITY_INVALID');
    const ceiling = freezeInvestigationCaller({ ...actor, roles: [], permissions: ['chat:view', 'config:view'], instanceScopes: {}, resourceBoundary: { instanceIds: [], serverIds: [], networkDeviceIds: [] } });
    for (const component of ['api', 'collector', 'queue', 'agent'] as const) bindings.push({
      source: `slide.system.${component}`, verified: config.automatic,
      allowedOrigins: ['user_operation', 'collector', 'workflow', 'investigation_engine'],
      policy: { id: `system-${component}`, version: 1, domain: budget.domain, actor: ceiling, profileId: 'system', profileVersion: 1,
        resources: [], component, kinds: ['system.failure'], threshold: 1, windowMs: 300_000, cooldownMs: 600_000, criticalSingle: true, reserveTokens: 32_000 },
    });
  }
  const ledger = new MysqlInvestigationBudgetLedger(poolProvider, budget.policy);
  const bridge = new MysqlSystemEventBridge(poolProvider, bindings, b => new MysqlOperationalEventIngest(poolProvider, b, ledger, authorization), authorization);
  const publisher = config.enabled ? new SystemFailurePublisher(f => bridge.record(f)) : undefined;
  let uninstall: (() => void) | undefined;
  const source = options.source ?? sourceManagementService;
  return {
    bridge, publisher, enabled: config.enabled,
    collectionActive: () => config.enabled && !!uninstall,
    async observation() {
      const base = {
        configurationSource: 'deployment-environment', applyMode: 'restart',
        collection: { configured: config.enabled, effective: config.enabled && !!uninstall },
        automatic: { configured: config.automatic, effective: config.enabled && config.automatic && !!uninstall },
        publisher: publisher?.observation() ?? null,
      };
      const pool = poolProvider();
      if (!pool) return { ...base, quality: 'unknown', gaps: ['SYSTEM_STORE_UNAVAILABLE'], actual: null };
      const [[row]] = await pool.execute<RowDataPacket[]>(`SELECT COUNT(*) AS events, MAX(e.received_at) AS lastReceivedAt,
        COUNT(e.request_id) AS admissions, MAX(r.created_at) AS lastRunAt FROM operational_events e
        LEFT JOIN investigation_requests q ON q.id=e.request_id
        LEFT JOIN agent_runs r ON r.message_id=q.message_id AND r.session_id=JSON_UNQUOTE(JSON_EXTRACT(q.request_snapshot,'$.sessionId'))
        WHERE e.source IN ('slide.system.api','slide.system.collector','slide.system.queue','slide.system.agent')`);
      return {
        ...base, quality: config.enabled ? 'good' : 'unknown', gaps: config.enabled ? [] : ['SYSTEM_COLLECTION_DISABLED'],
        actual: { events: Number(row.events), admissions: Number(row.admissions),
          lastReceivedAt: row.lastReceivedAt ? new Date(row.lastReceivedAt).toISOString() : null,
          lastRunAt: row.lastRunAt ? new Date(row.lastRunAt).toISOString() : null },
      };
    },
    install() { if (publisher && !uninstall) uninstall = installSystemFailurePublisher(publisher); },
    async close() { uninstall?.(); uninstall = undefined; await publisher?.drain(); },
    toolsForInvestigation(actor: ActorContext, snapshot: Readonly<Record<string, any>>) {
      const ctx = snapshot.context, registry = new ToolRegistry();
      if (snapshot.profileId !== 'system' || ctx?.subject?.kind !== 'platform' || !ctx.from || !ctx.to) return registry;
      const occurred = Date.parse(ctx.from), received = Date.parse(ctx.to);
      if (!Number.isFinite(occurred) || !Number.isFinite(received)) throw new Error('SYSTEM_TOOL_SCOPE_INVALID');
      const to = new Date(occurred + Math.min(3_600_000, Math.max(0, received - occurred))).toISOString();
      for (const tool of createSystemTools({
        pool: poolProvider, caller: actor, bridge, source, authorization,
        scope: { investigationId: snapshot.id, component: ctx.subject.component as SystemComponent, from: ctx.from, to,
          ...(received > occurred + 3_600_000 || received < occurred ? { receivedAt: ctx.to } : {}) },
      })) registry.register({
        name: tool.name, description: tool.description, parameters: tool.parameters as Tool['parameters'],
        readOnly: true, requiresApproval: false, concurrencySafe: false, exclusive: true,
        execute: (args, execCtx) => tool.handler(args, { signal: execCtx?.signal }),
      });
      return registry;
    },
  };
}
export type SystemComposition = Awaited<ReturnType<typeof createSystemComposition>>;
