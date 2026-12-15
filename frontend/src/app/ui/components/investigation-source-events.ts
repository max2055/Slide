import { hasSlidePermission } from '../app-settings.ts';
import type { InvestigationRecord } from '../controllers/investigation-api.ts';

export interface UnifiedSourceEventRef {
  id: number;
  source: 'hertzbeat' | 'legacy';
  kind: 'alert' | 'group' | 'legacy';
  label: string;
  linkLabel: string;
  href: string;
  workbenchKey: string;
}

type InvestigationWithHertzBeatContext = InvestigationRecord & {
  externalSource?: 'hertzbeat' | string;
  context?: InvestigationRecord['context'] & {
    externalSource?: string;
    hertzbeatEventIds?: unknown[];
  };
  hertzBeatSource?: InvestigationRecord['hertzBeatSource'] & {
    kind?: 'alert' | 'group';
    eventId?: number;
  };
};

const VALID_HERTZBEAT_RETURN_RE = /^\/events\?view=(?:active&hertzbeat=alert|aggregate&hertzbeat=group):[1-9]\d*$/;

function validPositiveIds(values: unknown): number[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<number>();
  const result: number[] = [];
  for (const raw of values) {
    let parsed: number;
    if (typeof raw === 'number') {
      parsed = raw;
    } else if (typeof raw === 'string') {
      const prefixed = /^(?:alert|group):([1-9]\d*)$/.exec(raw.trim());
      parsed = prefixed ? Number(prefixed[1]) : Number(raw.trim());
    } else {
      parsed = Number.NaN;
    }
    if (Number.isSafeInteger(parsed) && parsed > 0 && !seen.has(parsed)) {
      seen.add(parsed);
      result.push(parsed);
    }
  }
  return result;
}

export function safeHertzBeatSourceLink(record: InvestigationRecord | null | undefined): string | null {
  const raw = record?.hertzBeatSource?.returnTo;
  return typeof raw === 'string' && VALID_HERTZBEAT_RETURN_RE.test(raw) ? raw : null;
}

function withReturnTo(baseHref: string, origin?: string | null): string {
  if (!origin) return baseHref;
  const url = new URL(baseHref, 'http://localhost');
  if (!url.searchParams.has('returnTo')) {
    url.searchParams.set('returnTo', origin);
  }
  return url.pathname + url.search;
}

export function extractInvestigationSourceEvents(
  record: InvestigationRecord | null | undefined,
  options: { permissions?: Set<string> | null; origin?: string | null; bypassPermissionCheck?: boolean } = {},
): UnifiedSourceEventRef[] {
  if (!record) return [];
  if (!options.bypassPermissionCheck && !hasSlidePermission(options.permissions ?? null, 'alert:view')) {
    return [];
  }
  const extended = record as InvestigationWithHertzBeatContext;
  const refs: UnifiedSourceEventRef[] = [];

  // 1. Legacy source events (preserve exact entry precedence over automatic sourceEventIds)
  const legacyIds = validPositiveIds(
    extended.context?.entry ? extended.context.entry.sourceEventIds : extended.sourceEventIds,
  );
  for (const id of legacyIds) {
    const query = new URLSearchParams({ view: 'aggregate', eventId: String(id) });
    if (options.origin) query.set('returnTo', options.origin);
    refs.push({
      id,
      source: 'legacy',
      kind: 'legacy',
      label: `事件 #${id}`,
      linkLabel: `查看事件 #${id}`,
      href: `/events?${query}`,
      workbenchKey: `source-event-${id}`,
    });
  }

  // 2. HertzBeat source events (frozen snapshot members, source eventId, and context.hertzbeatEventIds)
  const hertzBeatIds = validPositiveIds([
    ...(extended.hertzBeatSource?.members?.map(member => (member as { eventId?: unknown; id?: unknown }).eventId ?? (member as { id?: unknown }).id) ?? []),
    ...(extended.context?.hertzbeatEventIds ?? []),
    ...(extended.hertzBeatSource?.eventId ? [extended.hertzBeatSource.eventId] : []),
  ]);
  const validatedSourceReturn = safeHertzBeatSourceLink(record);
  const sourceKind = extended.hertzBeatSource?.kind;
  const sourceEventId = extended.hertzBeatSource?.eventId;

  for (const id of hertzBeatIds) {
    const useReturnHref = Boolean(
      validatedSourceReturn
      && (sourceKind === 'group' || sourceEventId === id || hertzBeatIds.length === 1),
    );
    const kind: 'alert' | 'group' = useReturnHref && sourceKind === 'group' ? 'group' : 'alert';
    const baseHref = useReturnHref
      ? validatedSourceReturn!
      : `/events?view=active&hertzbeat=alert:${id}`;
    refs.push({
      id,
      source: 'hertzbeat',
      kind,
      label: `告警 #${id}`,
      linkLabel: `查看告警 #${id}`,
      href: withReturnTo(baseHref, options.origin),
      workbenchKey: `hertzbeat-event-${id}`,
    });
  }

  return refs;
}

export function extractInvestigationWorkflowEventIds(record: InvestigationRecord | null | undefined): number[] {
  if (!record) return [];
  const extended = record as InvestigationWithHertzBeatContext;
  return validPositiveIds([
    ...(extended.context?.entry?.sourceEventIds ?? []),
    ...(extended.hertzBeatSource?.members?.map(member => member.eventId) ?? []),
    ...(extended.context?.hertzbeatEventIds ?? []),
    ...(extended.sourceEventIds ?? []),
  ]);
}

export function formatHandoffSourceEvents(record: InvestigationRecord): string {
  const refs = extractInvestigationSourceEvents(record, { bypassPermissionCheck: true });
  if (!refs.length) return '未关联事件';
  return refs.map(ref => (ref.source === 'hertzbeat' ? `HertzBeat 告警 #${ref.id}` : `#${ref.id}`)).join('、');
}

export function formatHandoffReturnTo(record: InvestigationRecord): string {
  const entryReturn = record.context?.entry?.returnTo;
  if (entryReturn) return entryReturn;
  const hertzBeatReturn = safeHertzBeatSourceLink(record);
  if (hertzBeatReturn) return hertzBeatReturn;
  const refs = extractInvestigationSourceEvents(record, { bypassPermissionCheck: true });
  const firstHertzBeat = refs.find(ref => ref.source === 'hertzbeat');
  if (firstHertzBeat) return firstHertzBeat.href;
  return '原调查';
}
