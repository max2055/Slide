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
  context?: InvestigationRecord['context'] & { externalSource?: string; hertzbeatEventIds?: unknown[] };
  hertzBeatSource?: InvestigationRecord['hertzBeatSource'] & { kind?: 'alert' | 'group'; eventId?: number };
};

const VALID_HERTZBEAT_RETURN_RE = /^\/events\?view=(?:active&hertzbeat=alert|aggregate&hertzbeat=group):[1-9]\d*$/;

function validPositiveIds(values: unknown): number[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<number>();
  const result: number[] = [];
  for (const raw of values) {
    let parsed: number;
    if (typeof raw === 'number') parsed = raw;
    else if (typeof raw === 'string') {
      const prefixed = /^(?:alert|group):([1-9]\d*)$/.exec(raw.trim());
      parsed = prefixed ? Number(prefixed[1]) : Number(raw.trim());
    } else parsed = Number.NaN;
    if (Number.isSafeInteger(parsed) && parsed > 0 && !seen.has(parsed)) { seen.add(parsed); result.push(parsed); }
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
  if (!url.searchParams.has('returnTo')) url.searchParams.set('returnTo', origin);
  return url.pathname + url.search;
}

export function extractInvestigationSourceEvents(
  record: InvestigationRecord | null | undefined,
  options: { permissions?: Set<string> | null; origin?: string | null; bypassPermissionCheck?: boolean } = {},
): UnifiedSourceEventRef[] {
  if (!record || (!options.bypassPermissionCheck && !hasSlidePermission(options.permissions ?? null, 'alert:view'))) return [];
  const extended = record as InvestigationWithHertzBeatContext;
  const refs: UnifiedSourceEventRef[] = [];

  for (const id of validPositiveIds(extended.context?.entry ? extended.context.entry.sourceEventIds : extended.sourceEventIds)) {
    const query = new URLSearchParams({ view: 'aggregate', eventId: String(id) });
    if (options.origin) query.set('returnTo', options.origin);
    refs.push({ id, source: 'legacy', kind: 'legacy', label: `事件 #${id}`, linkLabel: `查看事件 #${id}`, href: `/events?${query}`, workbenchKey: `source-event-${id}` });
  }

  const hertzBeatIds = validPositiveIds([
    ...(extended.hertzBeatSource?.members?.map((m) => (m as { eventId?: unknown; id?: unknown }).eventId ?? (m as { id?: unknown }).id) ?? []),
    ...(extended.context?.hertzbeatEventIds ?? []),
    ...(extended.hertzBeatSource?.eventId ? [extended.hertzBeatSource.eventId] : []),
  ]);
  const validatedSourceReturn = safeHertzBeatSourceLink(record);
  const sourceKind = extended.hertzBeatSource?.kind;
  const sourceEventId = extended.hertzBeatSource?.eventId;

  for (const id of hertzBeatIds) {
    const useReturnHref = Boolean(validatedSourceReturn && (sourceKind === 'group' || sourceEventId === id || hertzBeatIds.length === 1));
    const kind: 'alert' | 'group' = useReturnHref && sourceKind === 'group' ? 'group' : 'alert';
    const baseHref = useReturnHref ? validatedSourceReturn! : `/events?view=active&hertzbeat=alert:${id}`;
    refs.push({ id, source: 'hertzbeat', kind, label: `告警 #${id}`, linkLabel: `查看告警 #${id}`, href: withReturnTo(baseHref, options.origin), workbenchKey: `hertzbeat-event-${id}` });
  }
  return refs;
}

export function extractInvestigationWorkflowEventIds(record: InvestigationRecord | null | undefined): number[] {
  if (!record) return [];
  const extended = record as InvestigationWithHertzBeatContext;
  return validPositiveIds([
    ...(extended.context?.entry?.sourceEventIds ?? []),
    ...(extended.hertzBeatSource?.members?.map((m) => m.eventId) ?? []),
    ...(extended.context?.hertzbeatEventIds ?? []),
    ...(extended.sourceEventIds ?? []),
  ]);
}

export function formatHandoffSourceEvents(record: InvestigationRecord): string {
  const refs = extractInvestigationSourceEvents(record, { bypassPermissionCheck: true });
  return refs.length ? refs.map((r) => (r.source === 'hertzbeat' ? `HertzBeat 告警 #${r.id}` : `#${r.id}`)).join('、') : '未关联事件';
}

export function formatHandoffReturnTo(record: InvestigationRecord): string {
  return record.context?.entry?.returnTo
    || safeHertzBeatSourceLink(record)
    || extractInvestigationSourceEvents(record, { bypassPermissionCheck: true }).find((r) => r.source === 'hertzbeat')?.href
    || '原调查';
}
