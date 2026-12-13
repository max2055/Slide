import type { RowDataPacket } from 'mysql2/promise';
import { ActorAuthenticationError, actorContextService, type ActorContext } from '../auth/actor-context.js';
import { hasPermission } from '../auth/require-permission.js';
import { dbConnection } from '../db-connection.js';
import { canReadResource } from '../resources/resource-service.js';
import { freezeInvestigationCaller } from './authorization.js';
import { InvestigationStoreError, type InvestigationRecord } from './store.js';

function eventAuthority(actor: ActorContext): string {
  return JSON.stringify([actor.roles, actor.permissions, actor.instanceScopes, actor.resourceBoundary]);
}

async function canReadEventRow(pool: { execute: Function }, actor: ActorContext, event: RowDataPacket): Promise<boolean> {
  const instanceId = Number(event.instance_id);
  if (Number.isSafeInteger(instanceId) && instanceId > 0) {
    return canReadResource(actor, { type: 'instance', id: instanceId });
  }
  const eventId = Number(event.id);
  if (Number.isSafeInteger(eventId) && eventId > 0) {
    const [rows] = await pool.execute('SELECT payload FROM metric_trigger_episodes WHERE event_id = ? LIMIT 1', [eventId]);
    const payload = rows?.[0]?.payload;
    const ref = payload ? (typeof payload === 'string' ? JSON.parse(payload) : payload)?.resource : null;
    const refId = Number(ref?.id);
    if (ref && ['instance', 'server', 'network_device'].includes(ref.type) && Number.isSafeInteger(refId) && refId > 0) {
      return canReadResource(actor, { type: ref.type, id: refId });
    }
  }
  return actor.permissions.includes('*') && !actor.resourceBoundary;
}

/** Manual entry keeps its original bindings. Automatic links grant no access. */
export async function automaticSourceEventIds(actor: ActorContext, record: InvestigationRecord): Promise<number[]> {
  if (record.context?.entry || !hasPermission(new Set(actor.permissions), 'alert:view')) return [];
  const caller = freezeInvestigationCaller(actor);
  const pool = dbConnection.getPool();
  if (!pool) return [];
  const [events] = await pool.execute<RowDataPacket[]>(`SELECT DISTINCT e.id, e.instance_id
    FROM investigation_alert_owners o
    JOIN alert_event_members m ON m.alert_id = o.alert_id
    JOIN alert_events e ON e.id = m.event_id
    WHERE o.investigation_id = ? AND o.lane = 'investigation'
      AND JSON_UNQUOTE(JSON_EXTRACT(o.command_snapshot, '$.trigger')) = 'auto'
    ORDER BY e.id DESC`, [record.id]);
  if (!events.length) return [];

  try {
    const live = await actorContextService.revalidateActor(caller, caller.requestId);
    if (!hasPermission(new Set(live.permissions), 'alert:view')) return [];
    const sameScope = eventAuthority(caller) === eventAuthority(live);
    const ids: number[] = [];
    for (const event of events) {
      const id = Number(event.id);
      if (Number.isSafeInteger(id) && id > 0 && await canReadEventRow(pool, live, event)
        && (sameScope || await canReadEventRow(pool, caller, event))) ids.push(id);
    }
    const final = await actorContextService.revalidateActor(caller, caller.requestId);
    return eventAuthority(final) === eventAuthority(live) ? ids : [];
  } catch (error) {
    if (error instanceof ActorAuthenticationError) throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
    throw error;
  }
}
