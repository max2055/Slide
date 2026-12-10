import type { DetailResourceType } from './resource-detail-context.js';
import { isRecord, ranges, type HistoryRange } from './hertzbeat-viewer-protocol.js';

export type ViewerMode = 'live' | 'history' | 'native' | 'inactive';
type ViewerPage = Extract<ViewerMode, 'live' | 'history'>;

export interface ViewerSelection {
  metricId: string;
  range: HistoryRange;
  dimension?: string | null;
}

export function nativeMetricLink(type: DetailResourceType, id: number | null): boolean {
  const params = new URLSearchParams(location.search);
  return params.get('detailTab') !== 'live' && params.get('detailTab') !== 'history'
    && params.get('metricResource') === `${type}:${id}` && Boolean(params.get('metric'));
}

export function activeMetricDetailTab(tab: string, bound: boolean, nativeLink: boolean): string {
  if (tab === 'metrics' && bound && !nativeLink) return 'live';
  if ((tab === 'live' || tab === 'history') && !bound) return 'metrics';
  return tab;
}

const nativeMetrics = { key: 'metrics', label: '指标与趋势' };
const viewerTabs = [{ key: 'live', label: '实时数据' }, { key: 'history', label: '历史趋势' }];

export function metricDetailTabs(bound: boolean, active: string, slideMonitoring = true) {
  if (!bound) return [slideMonitoring ? nativeMetrics : { key: 'metrics', label: '监控数据' }];
  return active === 'metrics' ? [...viewerTabs, nativeMetrics] : viewerTabs;
}

export function metricViewerMode(tab: string, nativeLink: boolean): ViewerMode {
  if (tab === 'history') return 'history';
  if (tab === 'metrics' && nativeLink) return 'native';
  return tab === 'metrics' || tab === 'live' ? 'live' : 'inactive';
}

export function parseViewerSelection(value: unknown): ViewerSelection | undefined {
  if (!isRecord(value)) return;
  const { metricId, range, dimension } = value;
  if (typeof metricId !== 'string' || metricId.length === 0 || metricId.length > 128
    || !ranges.includes(range as HistoryRange)
    || (dimension !== undefined && dimension !== null && (typeof dimension !== 'string' || dimension.length > 1024))) return;
  return { metricId, range: range as HistoryRange, dimension: typeof dimension === 'string' ? dimension : dimension === null ? null : undefined };
}

function savedViewerState(type: DetailResourceType, id: number): Record<string, unknown> {
  const stored: unknown = history.state?.hertzbeatViewerSelection;
  return isRecord(stored) && stored.resource === `${type}:${id}` ? stored : {};
}

export function viewerSelection(type: DetailResourceType, id: number, page: ViewerPage): ViewerSelection | undefined {
  const stored = savedViewerState(type, id);
  const live = parseViewerSelection(stored.live);
  const trend = parseViewerSelection(stored.history);
  if (page === 'history') return trend ?? live;
  return live && trend ? { ...live, range: trend.range } : live ?? trend;
}

export function saveViewerSelection(type: DetailResourceType, id: number | null, page: ViewerPage, selected: ViewerSelection) {
  if (id === null) return;
  const state: Record<string, unknown> = { ...savedViewerState(type, id), resource: `${type}:${id}`, [page]: selected };
  history.replaceState({ ...history.state, hertzbeatViewerSelection: state }, '');
}

export function viewerRange(type: DetailResourceType, id: number): HistoryRange | undefined {
  const range = savedViewerState(type, id).range;
  return ranges.includes(range as HistoryRange) ? range as HistoryRange : undefined;
}

export function saveViewerRange(type: DetailResourceType, id: number, range: HistoryRange) {
  const state: Record<string, unknown> = { ...savedViewerState(type, id), resource: `${type}:${id}`, range };
  delete state.history;
  history.replaceState({ ...history.state, hertzbeatViewerSelection: state }, '');
}

export function openViewerHistory(host: HTMLElement & { updateComplete: Promise<unknown> }, type: DetailResourceType, id: number | null, selected: ViewerSelection) {
  saveViewerSelection(type, id, 'history', selected);
  void host.updateComplete.then(() => {
    const tab = (host.shadowRoot ?? host).querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
    tab?.focus({ preventScroll: true });
    tab?.scrollIntoView?.({ block: 'nearest' });
  });
}
