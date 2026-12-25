import { actorContextService, type ActorContext } from '../auth/actor-context.js';
import { hasInstanceAccess } from '../auth/require-instance-access.js';
import { hasPermission } from '../auth/require-permission.js';
import { databaseService } from '../database-service.js';
import { instanceDatabaseService } from '../instance-database-service.js';
import { hertzBeatRuntime } from '../monitoring/hertzbeat/runtime.js';
import { instanceAccessLifecycle } from '../resources/instance-access-lifecycle.js';
import { authorizeDatabaseTarget, type AuthorizedDatabaseTarget } from '../security/database-target-policy.js';
import { rejectPlaintextCredentialArgs } from '../tools/credential-guard.js';
import type { AnyAgentTool, ToolResult } from '../tools/types.js';
import {
  handleActivityToolFailure, MANAGED_ACTIVITY_TARGET_POLICY_OPTIONS,
  type ActivityDbType, type ActivityToolName,
} from './activity-tool-support.js';

export const ACTIVITY_LIMITS = { active: 25, stateBucket: 30, trx: 25, lockEdge: 64 } as const;
export const WAIT_GRAPH_TRUNCATED_NOTE = 'WAIT_GRAPH_TRUNCATED_COUNTS_AND_CYCLES_MAY_BE_INCOMPLETE';
const ALLOWED_INSTANCE_ARGS = new Set(['instance_id']);

export interface DegradedSection { section: string; reason: string; }

export function toFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : null;
}
export function toPositiveInt(value: unknown): number | null {
  const num = toFiniteNumber(value);
  return num !== null && Number.isSafeInteger(num) && num > 0 ? num : null;
}
export function toIdString(value: unknown): string | null {
  if (value == null) return null;
  const str = String(value).trim();
  return /^[0-9A-Za-z._-]{1,48}$/.test(str) && str !== '0' ? str : null;
}
export function toIsoOrNull(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value === 'string') { const t = Date.parse(value); return Number.isFinite(t) ? new Date(t).toISOString() : null; }
  return null;
}
export const toLowerStringOrNull = (value: unknown): string | null => typeof value === 'string' && value ? value.toLowerCase() : null;
export const strOrNull = (value: unknown): string | null => typeof value === 'string' ? value : null;
export const compareNullableString = (a: string | null, b: string | null): number => a === b ? 0 : a === null ? 1 : b === null ? -1 : a.localeCompare(b);
export const compareNullableNumberDesc = (a: number | null, b: number | null): number => a === b ? 0 : a === null ? 1 : b === null ? -1 : b - a;
export const mergeNullableString = (cur: string | null, cand: string | null): string | null => cur === null ? cand : cand === null ? cur : cand.localeCompare(cur) < 0 ? cand : cur;
export const mergeMaxNumber = (cur: number | null, cand: number | null): number | null => cur === null ? cand : cand === null ? cur : Math.max(cur, cand);
export const mergeEarliestIso = (cur: string | null, cand: string | null): string | null => cur === null ? cand : cand === null ? cur : Date.parse(cand) < Date.parse(cur) ? cand : cur;

export function sliceBounded<T>(rows: readonly T[], limit: number): { items: T[]; truncated: boolean } {
  const truncated = rows.length > limit;
  return { items: truncated ? rows.slice(0, limit) : [...rows], truncated };
}

export function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal, fallbackReason = 'INVESTIGATION_ABORTED'): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error(fallbackReason));
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_res, rej) => {
    onAbort = () => rej(signal.reason ?? new Error(fallbackReason));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, abortPromise]).finally(() => { if (onAbort) signal.removeEventListener('abort', onAbort); });
}

export function normalizeColumnRows(result: { rows?: unknown[]; metaData?: Array<{ name?: string }> } | undefined): Array<Record<string, unknown>> {
  const rows = result?.rows;
  if (!Array.isArray(rows) || !rows.length) return [];
  const metaNames = Array.isArray(result?.metaData) ? result!.metaData!.map((c, i) => typeof c?.name === 'string' && c.name ? c.name.toLowerCase() : `col_${i}`) : [];
  const out: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    if (Array.isArray(row)) {
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < row.length; i++) obj[metaNames[i] ?? `col_${i}`] = row[i];
      out.push(obj);
    } else if (row && typeof row === 'object') {
      const obj: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row as Record<string, unknown>)) obj[k.toLowerCase()] = v;
      out.push(obj);
    }
  }
  return out;
}

export async function runDegradedSection<T>(
  section: string, signal: AbortSignal | undefined, degradedSections: DegradedSection[],
  sanitizeReason: (err: unknown) => string, fn: () => Promise<T>, fallback: T, onError?: (err: unknown) => Promise<void> | void,
): Promise<T> {
  try { return await fn(); }
  catch (err: unknown) {
    signal?.throwIfAborted();
    if (onError) await onError(err);
    degradedSections.push({ section, reason: sanitizeReason(err) });
    return fallback;
  }
}

export interface LockWaitGraphSummary<Edge, Root> {
  edges: Edge[]; root_blockers: Root[]; has_cycle: boolean; truncated: boolean; graph_complete: boolean; uncertainty_note?: string;
}

export function analyzeLockWaitGraph<Id extends string | number, Edge, BlockerMeta, Root>(params: {
  edges: readonly Edge[]; truncated: boolean; compareId: (a: Id, b: Id) => number;
  getWaiterId: (edge: Edge) => Id | null; getBlockerId: (edge: Edge) => Id | null;
  initBlocker: (blockerId: Id, edge: Edge) => BlockerMeta; mergeBlocker?: (existing: BlockerMeta, edge: Edge) => void;
  recordWaiterSession?: (waiterId: Id, edge: Edge, map: Map<Id, string>) => void;
  getBlockedKey?: (waiterId: Id, waiterSessionMap: Map<Id, string>) => string | Id;
  buildRootBlocker: (blockerId: Id, meta: BlockerMeta, blockedCount: number) => Root;
  compareRootBlocker: (a: Root, b: Root) => number;
}): LockWaitGraphSummary<Edge, Root> {
  const dedupedEdges: Edge[] = [], edgeKeys = new Set<string>(), allNodes = new Set<Id>();
  const blockersByWaiter = new Map<Id, Set<Id>>(), waitersByBlocker = new Map<Id, Set<Id>>();
  const waiterSessionMap = new Map<Id, string>(), blockerMeta = new Map<Id, BlockerMeta>();
  const addSet = (map: Map<Id, Set<Id>>, k: Id, v: Id) => { let s = map.get(k); if (!s) map.set(k, s = new Set()); s.add(v); };

  for (const edge of params.edges) {
    const wId = params.getWaiterId(edge), bId = params.getBlockerId(edge);
    if (wId !== null && bId !== null) {
      const pairKey = `${String(wId)}->${String(bId)}`;
      if (!edgeKeys.has(pairKey)) { edgeKeys.add(pairKey); dedupedEdges.push(edge); }
      allNodes.add(wId); allNodes.add(bId);
      addSet(blockersByWaiter, wId, bId); addSet(waitersByBlocker, bId, wId);
    }
    if (wId !== null && params.recordWaiterSession) params.recordWaiterSession(wId, edge, waiterSessionMap);
    if (bId !== null) {
      const existing = blockerMeta.get(bId);
      if (!existing) blockerMeta.set(bId, params.initBlocker(bId, edge));
      else params.mergeBlocker?.(existing, edge);
    }
  }

  const color = new Map<Id, 0 | 1 | 2>();
  let hasCycle = false;
  for (const start of [...allNodes].sort(params.compareId)) {
    if ((color.get(start) ?? 0) !== 0) continue;
    const stack: Array<{ node: Id; nexts: Id[]; index: number }> = [{ node: start, nexts: [...(blockersByWaiter.get(start) ?? [])].sort(params.compareId), index: 0 }];
    color.set(start, 1);
    while (stack.length) {
      const frame = stack[stack.length - 1]!;
      if (frame.index >= frame.nexts.length) { color.set(frame.node, 2); stack.pop(); continue; }
      const next = frame.nexts[frame.index++]!, nextColor = color.get(next) ?? 0;
      if (nextColor === 1) hasCycle = true;
      else if (nextColor === 0) {
        color.set(next, 1);
        stack.push({ node: next, nexts: [...(blockersByWaiter.get(next) ?? [])].sort(params.compareId), index: 0 });
      }
    }
  }

  const root_blockers = [...blockerMeta.keys()].filter(id => !blockersByWaiter.get(id)?.size).sort(params.compareId)
    .map(rootId => {
      const visited = new Set<Id>(), blockedKeys = new Set<string | Id>(), queue: Id[] = [...(waitersByBlocker.get(rootId) ?? [])];
      while (queue.length) {
        const wId = queue.shift()!;
        if (visited.has(wId) || wId === rootId) continue;
        visited.add(wId);
        blockedKeys.add(params.getBlockedKey ? params.getBlockedKey(wId, waiterSessionMap) : wId);
        for (const up of waitersByBlocker.get(wId) ?? []) if (!visited.has(up)) queue.push(up);
      }
      return params.buildRootBlocker(rootId, blockerMeta.get(rootId)!, blockedKeys.size);
    })
    .sort(params.compareRootBlocker);

  return {
    edges: dedupedEdges, root_blockers, has_cycle: hasCycle, truncated: params.truncated, graph_complete: !params.truncated,
    ...(params.truncated ? { uncertainty_note: WAIT_GRAPH_TRUNCATED_NOTE } : {}),
  };
}

export async function isHertzBeatDbEnabled(): Promise<boolean> {
  return hertzBeatRuntime.isCachedDbEnabled() || await hertzBeatRuntime.resolve().then(r => r?.mode === 'db', () => false);
}

export type InstancePublicConnectionMetadata = NonNullable<Awaited<ReturnType<typeof instanceDatabaseService.getPublicConnectionMetadata>>>;
export interface DirectActivityRunContext {
  id: number; instance: InstancePublicConnectionMetadata; password: string; target: AuthorizedDatabaseTarget;
  signal?: AbortSignal; revalidateAfterQuery: () => Promise<boolean>;
}

export async function runDirectActivityTool(params: {
  toolName: ActivityToolName; dbType: ActivityDbType; denied: ToolResult<never>;
  args: Record<string, unknown>; context?: Parameters<AnyAgentTool['handler']>[1];
  credentialGuardMessage?: string; rejectExtraArgs?: boolean;
  isDirectAllowed: (id: number) => Promise<boolean>; verifyTarget: (id: number, dbType: string) => Promise<boolean>;
  verifyTargetAfterQuery?: boolean; execute: (run: DirectActivityRunContext) => Promise<ToolResult<unknown>>;
}): Promise<ToolResult<unknown>> {
  const { args, context, denied } = params;
  if (params.credentialGuardMessage) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return denied;
    const violation = rejectPlaintextCredentialArgs(args, { allowCredentialRef: false, message: params.credentialGuardMessage });
    if (violation) return violation;
  }
  if (params.rejectExtraArgs && Object.keys(args).some(k => !ALLOWED_INSTANCE_ARGS.has(k))) return denied;

  const id = args.instance_id, actor = context?.actor;
  if (!context?.sessionId || !context.investigationId || context.policyDecision?.allow !== true
    || !actor || actor.principalKind === 'service' || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return denied;
  if (!await params.isDirectAllowed(id) || !actor.resourceBoundary?.instanceIds.includes(id)) return denied;

  const permitted = (cur: ActorContext) => cur.principalKind !== 'service'
    && hasPermission(new Set(cur.permissions), 'instance:query')
    && hasInstanceAccess(cur, id, 'read-only')
    && (!cur.resourceBoundary || cur.resourceBoundary.instanceIds.includes(id));
  if (!permitted(actor)) return denied;

  try {
    return await instanceAccessLifecycle.track(id, async () => {
      context.signal?.throwIfAborted();
      if (!permitted(await actorContextService.revalidateActor(actor, actor.requestId))) return denied;
      const instance = await instanceDatabaseService.getPublicConnectionMetadata(id);
      if (!instance || !await params.verifyTarget(id, instance.db_type)) return denied;
      const password = await instanceDatabaseService.getInstancePassword(id);
      if (!password) return { success: false, errorCode: 'INVESTIGATION_CREDENTIAL_UNAVAILABLE', error: '尚未配置独立调查凭据' };
      const target = await authorizeDatabaseTarget({ host: instance.host, port: instance.port, dbType: instance.db_type }, MANAGED_ACTIVITY_TARGET_POLICY_OPTIONS);
      await instanceAccessLifecycle.assertAvailable(id);
      const current = await instanceDatabaseService.getPublicConnectionMetadata(id);
      if (!current || !await params.verifyTarget(id, current.db_type)
        || current.host !== instance.host || current.port !== instance.port
        || current.database_name !== instance.database_name || current.username !== instance.username
        || !permitted(await actorContextService.revalidateActor(actor, actor.requestId))) return denied;

      const revalidateAfterQuery = async (): Promise<boolean> => {
        context.signal?.throwIfAborted();
        await instanceAccessLifecycle.assertAvailable(id);
        if (params.verifyTargetAfterQuery && !await params.verifyTarget(id, instance.db_type)) return false;
        return permitted(await actorContextService.revalidateActor(actor, actor.requestId));
      };
      return await params.execute({ id, instance, password, target, signal: context.signal, revalidateAfterQuery });
    });
  } catch (err) {
    return handleActivityToolFailure(err, { toolName: params.toolName, dbType: params.dbType, instanceId: id, investigationId: context.investigationId, signal: context.signal });
  }
}

export async function isDefaultDirectInvestigationAllowed(): Promise<boolean> {
  return (await isHertzBeatDbEnabled()) || databaseService.isOnDemandMode();
}
