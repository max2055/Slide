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
  handleActivityToolFailure,
  MANAGED_ACTIVITY_TARGET_POLICY_OPTIONS,
  type ActivityDbType,
  type ActivityToolName,
} from './activity-tool-support.js';

export const ACTIVITY_LIMITS = {
  active: 25,
  stateBucket: 30,
  trx: 25,
  lockEdge: 64,
} as const;

export const WAIT_GRAPH_TRUNCATED_NOTE = 'WAIT_GRAPH_TRUNCATED_COUNTS_AND_CYCLES_MAY_BE_INCOMPLETE';

const ALLOWED_INSTANCE_ARGS = new Set(['instance_id']);

export interface DegradedSection {
  section: string;
  reason: string;
}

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
  if (value === null || value === undefined) return null;
  const str = String(value).trim();
  return /^[0-9A-Za-z._-]{1,48}$/.test(str) && str !== '0' ? str : null;
}

export function toIsoOrNull(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  return null;
}

export function toLowerStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value ? value.toLowerCase() : null;
}

export function compareNullableString(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a.localeCompare(b);
}

export function compareNullableNumberDesc(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

export function mergeNullableString(current: string | null, candidate: string | null): string | null {
  if (current === null) return candidate;
  if (candidate === null) return current;
  return candidate.localeCompare(current) < 0 ? candidate : current;
}

export function mergeMaxNumber(current: number | null, candidate: number | null): number | null {
  if (current === null) return candidate;
  if (candidate === null) return current;
  return Math.max(current, candidate);
}

export function mergeEarliestIso(current: string | null, candidate: string | null): string | null {
  if (current === null) return candidate;
  if (candidate === null) return current;
  return Date.parse(candidate) < Date.parse(current) ? candidate : current;
}

export function sliceBounded<T>(rows: readonly T[], limit: number): { items: T[]; truncated: boolean } {
  const truncated = rows.length > limit;
  return { items: truncated ? rows.slice(0, limit) : [...rows], truncated };
}

export function normalizeColumnRows(
  result: { rows?: unknown[]; metaData?: Array<{ name?: string }> } | undefined,
): Array<Record<string, unknown>> {
  const rows = result?.rows;
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const metaNames = Array.isArray(result?.metaData)
    ? result.metaData.map((col, idx) => (typeof col?.name === 'string' && col.name ? col.name.toLowerCase() : `col_${idx}`))
    : [];
  const out: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    if (Array.isArray(row)) {
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < row.length; i++) {
        obj[metaNames[i] ?? `col_${i}`] = row[i];
      }
      out.push(obj);
    } else if (row && typeof row === 'object') {
      const obj: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row as Record<string, unknown>)) {
        obj[k.toLowerCase()] = v;
      }
      out.push(obj);
    }
  }
  return out;
}

export async function runDegradedSection<T>(
  section: string,
  signal: AbortSignal | undefined,
  degradedSections: DegradedSection[],
  sanitizeReason: (err: unknown) => string,
  fn: () => Promise<T>,
  fallback: T,
  onError?: (err: unknown) => Promise<void> | void,
): Promise<T> {
  try {
    return await fn();
  } catch (err: unknown) {
    signal?.throwIfAborted();
    if (onError) await onError(err);
    degradedSections.push({ section, reason: sanitizeReason(err) });
    return fallback;
  }
}

export interface LockWaitGraphSummary<Edge, Root> {
  edges: Edge[];
  root_blockers: Root[];
  has_cycle: boolean;
  truncated: boolean;
  graph_complete: boolean;
  uncertainty_note?: string;
}

/**
 * Shared order-independent directed lock-wait graph analyzer:
 * - Deduplicates waiter -> blocker edges
 * - Detects cycles via iterative 3-color DFS over deterministically sorted node IDs
 * - Computes exact distinct blocked sessions per root blocker via reverse BFS
 * - Surfaces explicit uncertainty note when input edges were truncated
 */
export function analyzeLockWaitGraph<Id extends string | number, Edge, BlockerMeta, Root>(params: {
  edges: readonly Edge[];
  truncated: boolean;
  compareId: (a: Id, b: Id) => number;
  getWaiterId: (edge: Edge) => Id | null;
  getBlockerId: (edge: Edge) => Id | null;
  initBlocker: (blockerId: Id, edge: Edge) => BlockerMeta;
  mergeBlocker?: (existing: BlockerMeta, edge: Edge) => void;
  recordWaiterSession?: (waiterId: Id, edge: Edge, map: Map<Id, string>) => void;
  getBlockedKey?: (waiterId: Id, waiterSessionMap: Map<Id, string>) => string | Id;
  buildRootBlocker: (blockerId: Id, meta: BlockerMeta, blockedCount: number) => Root;
  compareRootBlocker: (a: Root, b: Root) => number;
}): LockWaitGraphSummary<Edge, Root> {
  const dedupedEdges: Edge[] = [];
  const edgeKeys = new Set<string>();
  const blockersByWaiter = new Map<Id, Set<Id>>();
  const waitersByBlocker = new Map<Id, Set<Id>>();
  const waiterSessionMap = new Map<Id, string>();
  const blockerMeta = new Map<Id, BlockerMeta>();
  const allNodes = new Set<Id>();

  for (const edge of params.edges) {
    const wId = params.getWaiterId(edge);
    const bId = params.getBlockerId(edge);
    if (wId !== null && bId !== null) {
      const pairKey = `${String(wId)}->${String(bId)}`;
      if (!edgeKeys.has(pairKey)) {
        edgeKeys.add(pairKey);
        dedupedEdges.push(edge);
      }
      allNodes.add(wId);
      allNodes.add(bId);
      let bSet = blockersByWaiter.get(wId);
      if (!bSet) {
        bSet = new Set<Id>();
        blockersByWaiter.set(wId, bSet);
      }
      bSet.add(bId);
      let wSet = waitersByBlocker.get(bId);
      if (!wSet) {
        wSet = new Set<Id>();
        waitersByBlocker.set(bId, wSet);
      }
      wSet.add(wId);
    }
    if (wId !== null && params.recordWaiterSession) {
      params.recordWaiterSession(wId, edge, waiterSessionMap);
    }
    if (bId !== null) {
      const existing = blockerMeta.get(bId);
      if (!existing) {
        blockerMeta.set(bId, params.initBlocker(bId, edge));
      } else if (params.mergeBlocker) {
        params.mergeBlocker(existing, edge);
      }
    }
  }

  // Deterministic iterative 3-color DFS over sorted node IDs (0=unvisited, 1=visiting, 2=visited)
  const color = new Map<Id, 0 | 1 | 2>();
  let hasCycle = false;
  const sortedNodes = [...allNodes].sort(params.compareId);
  for (const start of sortedNodes) {
    if ((color.get(start) ?? 0) !== 0) continue;
    const stack: Array<{ node: Id; nexts: Id[]; index: number }> = [
      { node: start, nexts: [...(blockersByWaiter.get(start) ?? [])].sort(params.compareId), index: 0 },
    ];
    color.set(start, 1);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      if (frame.index >= frame.nexts.length) {
        color.set(frame.node, 2);
        stack.pop();
        continue;
      }
      const next = frame.nexts[frame.index++]!;
      const nextColor = color.get(next) ?? 0;
      if (nextColor === 1) {
        hasCycle = true;
      } else if (nextColor === 0) {
        color.set(next, 1);
        stack.push({ node: next, nexts: [...(blockersByWaiter.get(next) ?? [])].sort(params.compareId), index: 0 });
      }
    }
  }

  const rootIds = [...blockerMeta.keys()]
    .filter((id) => !(blockersByWaiter.get(id)?.size))
    .sort(params.compareId);

  const root_blockers = rootIds
    .map((rootId) => {
      const visitedWaiters = new Set<Id>();
      const blockedKeys = new Set<string | Id>();
      const queue: Id[] = [...(waitersByBlocker.get(rootId) ?? [])];
      while (queue.length > 0) {
        const wId = queue.shift()!;
        if (visitedWaiters.has(wId) || wId === rootId) continue;
        visitedWaiters.add(wId);
        blockedKeys.add(params.getBlockedKey ? params.getBlockedKey(wId, waiterSessionMap) : wId);
        for (const upstream of waitersByBlocker.get(wId) ?? []) {
          if (!visitedWaiters.has(upstream)) queue.push(upstream);
        }
      }
      return params.buildRootBlocker(rootId, blockerMeta.get(rootId)!, blockedKeys.size);
    })
    .sort(params.compareRootBlocker);

  return {
    edges: dedupedEdges,
    root_blockers,
    has_cycle: hasCycle,
    truncated: params.truncated,
    graph_complete: !params.truncated,
    ...(params.truncated ? { uncertainty_note: WAIT_GRAPH_TRUNCATED_NOTE } : {}),
  };
}

export async function isHertzBeatDbEnabled(): Promise<boolean> {
  return hertzBeatRuntime.isCachedDbEnabled()
    || await hertzBeatRuntime.resolve().then((r) => r?.mode === 'db', () => false);
}

export type InstancePublicConnectionMetadata = NonNullable<
  Awaited<ReturnType<typeof instanceDatabaseService.getPublicConnectionMetadata>>
>;

export interface DirectActivityRunContext {
  id: number;
  instance: InstancePublicConnectionMetadata;
  password: string;
  target: AuthorizedDatabaseTarget;
  signal?: AbortSignal;
  revalidateAfterQuery: () => Promise<boolean>;
}

export async function runDirectActivityTool(params: {
  toolName: ActivityToolName;
  dbType: ActivityDbType;
  denied: ToolResult<never>;
  args: Record<string, unknown>;
  context?: Parameters<AnyAgentTool['handler']>[1];
  credentialGuardMessage?: string;
  rejectExtraArgs?: boolean;
  isDirectAllowed: (id: number) => Promise<boolean>;
  verifyTarget: (id: number, dbType: string) => Promise<boolean>;
  verifyTargetAfterQuery?: boolean;
  execute: (run: DirectActivityRunContext) => Promise<ToolResult<unknown>>;
}): Promise<ToolResult<unknown>> {
  const { args, context, denied } = params;
  if (params.credentialGuardMessage) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return denied;
    const violation = rejectPlaintextCredentialArgs(args, {
      allowCredentialRef: false,
      message: params.credentialGuardMessage,
    });
    if (violation) return violation;
  }
  if (params.rejectExtraArgs && Object.keys(args).some((key) => !ALLOWED_INSTANCE_ARGS.has(key))) {
    return denied;
  }

  const id = args.instance_id;
  const actor = context?.actor;
  if (
    !context?.sessionId
    || !context.investigationId
    || context.policyDecision?.allow !== true
    || !actor
    || actor.principalKind === 'service'
    || typeof id !== 'number'
    || !Number.isSafeInteger(id)
    || id <= 0
  ) return denied;

  if (!await params.isDirectAllowed(id)) return denied;
  if (!actor.resourceBoundary?.instanceIds.includes(id)) return denied;

  const permitted = (current: ActorContext) => current.principalKind !== 'service'
    && hasPermission(new Set(current.permissions), 'instance:query')
    && hasInstanceAccess(current, id, 'read-only')
    && (!current.resourceBoundary || current.resourceBoundary.instanceIds.includes(id));
  if (!permitted(actor)) return denied;

  try {
    return await instanceAccessLifecycle.track(id, async () => {
      context.signal?.throwIfAborted();
      const live = await actorContextService.revalidateActor(actor, actor.requestId);
      if (!permitted(live)) return denied;

      const instance = await instanceDatabaseService.getPublicConnectionMetadata(id);
      if (!instance || !await params.verifyTarget(id, instance.db_type)) return denied;

      const password = await instanceDatabaseService.getInstancePassword(id);
      if (!password) {
        return { success: false, errorCode: 'INVESTIGATION_CREDENTIAL_UNAVAILABLE', error: '尚未配置独立调查凭据' };
      }

      const target = await authorizeDatabaseTarget(
        { host: instance.host, port: instance.port, dbType: instance.db_type },
        MANAGED_ACTIVITY_TARGET_POLICY_OPTIONS,
      );
      await instanceAccessLifecycle.assertAvailable(id);

      const current = await instanceDatabaseService.getPublicConnectionMetadata(id);
      if (
        !current
        || !await params.verifyTarget(id, current.db_type)
        || current.host !== instance.host
        || current.port !== instance.port
        || current.database_name !== instance.database_name
        || current.username !== instance.username
        || !permitted(await actorContextService.revalidateActor(actor, actor.requestId))
      ) return denied;

      const revalidateAfterQuery = async (): Promise<boolean> => {
        context.signal?.throwIfAborted();
        await instanceAccessLifecycle.assertAvailable(id);
        if (params.verifyTargetAfterQuery && !await params.verifyTarget(id, instance.db_type)) return false;
        return permitted(await actorContextService.revalidateActor(actor, actor.requestId));
      };

      return await params.execute({
        id,
        instance,
        password,
        target,
        signal: context.signal,
        revalidateAfterQuery,
      });
    });
  } catch (err) {
    return handleActivityToolFailure(err, {
      toolName: params.toolName,
      dbType: params.dbType,
      instanceId: id,
      investigationId: context.investigationId,
      signal: context.signal,
    });
  }
}

export async function isDefaultDirectInvestigationAllowed(): Promise<boolean> {
  return (await isHertzBeatDbEnabled()) || databaseService.isOnDemandMode();
}
