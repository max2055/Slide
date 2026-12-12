import '../../../components/stat-card.js';
import '../components/template-event-evidence.js';
import '../components/event-investigation-record.ts';
import type { EventInvestigationRecord } from '../components/event-investigation-record.ts';
import '../components/app-card.ts';
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { LitElement, html, css } from "lit";
import { keyed } from 'lit/directives/keyed.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { customElement, property, state } from "lit/decorators.js";
import { nothing } from "lit-html";
import { icons, renderIcon } from "../../../icons.js";
import { authFetch } from "../../../api/index.js";
import { showToast } from "../components/app-toast-container.js";
import { workspaceReturnTo } from '../workbench-routing.ts';
import { generateUUID } from '../uuid.ts';
import { returnToWorkbench } from '../workbench-position.ts';
import { eventDetailUrl, eventDisplayTitle, readEventId } from '../controllers/event-investigation-api.ts';
import { currentUserId } from '../controllers/operations-api.ts';
import { hasSlidePermission } from '../app-settings.ts';
import { ALERT_LEVELS, alertLevelLabel, alertLevelVariant } from '../alert-levels.js';
import { readCachedPermissions } from '../permissions.ts';

const API_BASE = "/api";
const EVENT_READ_TIMEOUT = 15_000;
const EVENT_LOCATION_KEY = 'slide.aggregate-event-location.v1';
const EVENT_GROUPS = {
  active: { status: 'open,investigating,handled', label: '活跃事件' },
  resolved: { status: 'resolved,closed', label: '已解决 / 已关闭' },
  other: { status: 'other', label: '历史未归类' },
} as const;
type EventGroup = keyof typeof EVENT_GROUPS;
type EventListPosition = {
  key: string;
  mainTop: number;
  listTop: number;
  focusId?: string;
  row?: { id: string; viewportTop: number; listOffset: number };
};

type EventListReturn = {
  token: string;
  eventId: number;
  group: EventGroup;
  page: number;
  severity: string;
  search: string;
  position: EventListPosition;
};

let eventListReturn: EventListReturn | undefined;
let eventListAuthority: string | null = null;

function currentEventListAuthority() {
  try {
    const payload = localStorage.getItem('token')?.split('.')[1];
    if (!payload) return null;
    const { userId, sessionVersion } = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    const permissions = readCachedPermissions();
    if (!readEventId(userId) || !readEventId(sessionVersion) || !permissions) return null;
    return JSON.stringify([userId, sessionVersion, [...permissions].sort()]);
  } catch { return null; }
}

function clearEventListReturn() {
  eventListReturn = undefined;
  eventListAuthority = null;
  try { sessionStorage.removeItem(EVENT_LOCATION_KEY); } catch { /* Optional navigation state. */ }
}

function rememberEventListReturn(location: EventListReturn) {
  eventListReturn = location;
  eventListAuthority = currentEventListAuthority();
  try {
    if (eventListAuthority) sessionStorage.setItem(EVENT_LOCATION_KEY, JSON.stringify({ authority: eventListAuthority, location }));
    else sessionStorage.removeItem(EVENT_LOCATION_KEY);
  } catch { /* The in-document history remains available. */ }
}

function readEventListReturn(): EventListReturn | undefined {
  const authority = currentEventListAuthority();
  if (eventListReturn && eventListAuthority === authority) return eventListReturn;
  try {
    const stored = JSON.parse(sessionStorage.getItem(EVENT_LOCATION_KEY) ?? 'null');
    const location = stored?.location as EventListReturn | undefined;
    const position = location?.position;
    if (authority && stored?.authority === authority && location && typeof location.token === 'string'
      && readEventId(location.eventId) && Object.hasOwn(EVENT_GROUPS, location.group)
      && Number.isSafeInteger(location.page) && location.page >= 0 && typeof location.severity === 'string'
      && typeof location.search === 'string' && position && typeof position.key === 'string'
      && Number.isFinite(position.mainTop) && Number.isFinite(position.listTop)
      && position.focusId === String(location.eventId)
      && (!position.row || readEventId(position.row.id) && Number.isFinite(position.row.viewportTop) && Number.isFinite(position.row.listOffset))) {
      eventListReturn = location;
      eventListAuthority = authority;
      return location;
    }
  } catch { /* Invalid navigation state is discarded. */ }
  clearEventListReturn();
}

if (typeof window !== 'undefined') {
  window.addEventListener('slide-permissions-loaded', () => {
    if (currentEventListAuthority()) readEventListReturn();
    else clearEventListReturn();
  });
  window.addEventListener('slide-session-expired', clearEventListReturn);
}

class EventListAccessError extends Error {}

function eventTarget(event: AlertEvent) {
  if (event.target_type === 'network_device' || event.network_device_id)
    return event.network_device_name || (event.network_device_id ? `网络设备 #${event.network_device_id}` : '网络设备未知');
  if (event.target_type === 'server' || event.server_id)
    return event.server_name || (event.server_id ? `服务器 #${event.server_id}` : '服务器未知');
  return event.instance_name || (event.instance_id ? `实例 #${event.instance_id}` : '目标未记录');
}

interface AlertEvent {
  id: string;
  title: string;
  description?: string;
  source_type?: string;
  status: string;
  severity: string;
  instance_id: number | null;
  instance_name?: string;
  target_type?: string;
  server_id?: number | null;
  server_name?: string;
  network_device_id?: number | null;
  network_device_name?: string;
  alert_count?: number;
  root_cause?: string;
  assignee?: string;
  assigned_to?: number | null;
  created_at: string;
  updated_at: string;
  closed_at?: string;
  verification_passed_at?: string | null;
  verification_reason?: string | null;
  verification_actor_id?: number | null;
}

interface EventStats {
  total: number;
  open: number;
  investigating: number;
  handled: number;
  resolved: number;
  closed: number;
  avg_resolution_time?: number;
}

interface MTTREntry {
  avg_mttr_minutes?: number;
  total_resolved?: number;
}

interface AlertMember {
  id: number;
  title: string;
  level: string;
  metric_name: string;
  metric_value: string;
  created_at: string;
}

interface EventLog {
  id: number;
  action: string;
  actor?: string;
  actor_id?: number | null;
  note?: string;
  created_at: string;
}

type EventNoteSubmission = { eventId: string; actorId: number; draft: string; note: string; key: string };
type EventNoteState = { submission: EventNoteSubmission | null; draft: string; sending: boolean; checked: boolean };
const eventNoteStates = new Map<string, EventNoteState>();
const EVENT_NOTE_CHANGED = 'slide-event-note-changed';

function eventLogDetails(log: EventLog): Record<string, any> | null {
  try {
    const value = JSON.parse(log.note ?? 'null');
    return value && typeof value === 'object' ? value : null;
  } catch { return null; }
}

@customElement("event-management-page")
export class EventManagementPage extends LitElement {
  @property({type:Number}) eventId = 0;
  @property() returnTo = '';
  @property({type:Boolean}) canViewInvestigations = false;
  @property({type:Boolean}) archived = false;
  static styles = [sharedFieldStyles, sharedBtnStyles, css`
    :host {
      display: flex;
      flex-direction: column;
      height: 100%;
      animation: fade-in 0.25s var(--ease-out);
    }

    /* Keep row geometry stable while preserving the entrance fade. */
    @keyframes fade-in {
      from { opacity: 0; }
      to { opacity: 1; }
    }

    .page {
      padding: 0;
      display: flex;
      flex-direction: column;
      flex: 1;
      min-height: 0;
    }
    .record { display:grid; gap:var(--space-md); min-width:0; }
    .record-nav, .record-status { display:flex; align-items:center; flex-wrap:wrap; gap:var(--space-sm) var(--space-md); }
    .record h3 { font-size:var(--text-xl); line-height:1.4; margin:0 0 var(--space-sm); overflow-wrap:anywhere; }
    .record-status { margin:var(--space-sm) 0; }
    .record-meta { margin:var(--space-sm) 0; color:var(--muted); overflow-wrap:anywhere; }
    .record-more > summary { cursor:pointer; color:var(--accent-text); }
    .record-overview { background:var(--card); border:1px solid var(--border); border-radius:var(--radius-md); overflow:hidden; }

    .page-top {
      flex-shrink: 0;
    }

    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: var(--space-lg);
    }

    .header h2 {
      font-size: var(--text-xl);
      font-weight: 600;
      color: var(--text-strong);
      margin: 0;
    }

    .stats-row {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
      gap: var(--space-md);
      margin-bottom: var(--space-lg);
    }

    .scope-note { margin: 0 0 var(--space-md); color: var(--muted); font-size: var(--text-sm); }
    .groups { display: flex; flex-wrap: wrap; gap: var(--space-sm); margin-bottom: var(--space-md); }
    .groups .tab {
      display: inline-flex;
      align-items: center;
      gap: var(--space-sm);
      padding: var(--space-sm) var(--space-md);
      border: 0;
      border-bottom: 2px solid transparent;
      background: transparent;
      color: var(--muted);
      font: inherit;
      cursor: pointer;
    }
    .groups .tab:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }

    .filter-bar {
      display: flex;
      align-items: center;
      gap: var(--space-sm);
      margin-bottom: var(--space-lg);
      flex-wrap: wrap;
    }

    .filter-bar label {
      font-size: var(--text-base);
      color: var(--muted);
    }

    .filter-bar select, .filter-bar input {
      padding: var(--space-sm) var(--space-md);
      border: 1px solid var(--border);
      border-radius: var(--radius-lg);
      background: var(--card);
      color: var(--text);
      font-size: var(--text-base);
      outline: none;
    }

    .filter-bar select:focus, .filter-bar input:focus {
      border-color: var(--border-strong);
    }

    .search-bar {
      display: flex;
      align-items: center;
      gap: var(--space-sm);
      flex: 1 1 240px;
      max-width: 380px;
      min-width: 0;
    }

    .search-bar input {
      flex: 1;
      padding: var(--space-sm) var(--space-md);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      background: var(--card);
      color: var(--text);
      font-size: var(--text-base);
      outline: none;
    }

    .search-bar input:focus {
      border-color: var(--border-strong);
    }

    .tab.active {
      color: var(--accent-text) !important;
      border-bottom-color: var(--accent) !important;
    }

    .tab:hover {
      color: var(--text) !important;
    }

    .empty-state {
      text-align: center;
      padding: 60px var(--space-xl);
      color: var(--muted);
      font-size: var(--text-md);
    }

    .empty-state .empty-icon {
      width: 48px;
      height: 48px;
      margin: 0 auto var(--space-md) auto;
      opacity: 0.5;
      color: var(--muted);
    }
    .empty-state .empty-icon svg {
      width: 100%;
      height: 100%;
    }

    .postmortem-section {
      margin-top: var(--space-md);
      padding-top: 12px;
      border-top: 1px solid var(--border);
    }

    .postmortem-item {
      padding: var(--space-md) var(--space-md);
      background: var(--bg-secondary);
      border-radius: var(--radius-md);
      font-size: var(--text-sm);
      margin-bottom: var(--space-sm);
      white-space: pre-wrap;
      word-break: break-word;
    }

    .postmortem-item .postmortem-time {
      font-size: var(--text-xs);
      color: var(--muted);
      margin-bottom: var(--space-xs);
    }

    .main-layout {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: var(--space-lg);
      flex: 1;
      min-height: 0;
      padding-bottom: 8px;
    }

    @media (max-width: 900px) {
      .main-layout { grid-template-columns: 1fr; }
    }

    .panel {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: var(--radius-lg);
      overflow: clip;
      display: flex;
      flex-direction: column;
    }

    .panel-header {
      padding: var(--space-md) var(--space-lg);
      background: var(--bg-tertiary);
      font-size: var(--text-base);
      font-weight: 600;
      color: var(--text-strong);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
    }

    .event-list {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
    }

    .event-item {
      display: block;
      width: 100%;
      text-align: left;
      color: inherit;
      font: inherit;
      background: transparent;
      border: 0;
      padding: var(--space-md) var(--space-lg);
      border-bottom: 1px solid var(--border);
      cursor: pointer;
      transition: background 0.15s;
    }

    .event-item:last-child { border-bottom: none; }
    .event-item:hover { background: var(--bg-secondary); }
    .event-item:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
    .event-item.selected { background: var(--bg-secondary); border-left: 3px solid var(--primary, #3b82f6); }

    .event-item .event-title {
      display: flex;
      align-items: baseline;
      gap: var(--space-sm);
      font-size: var(--text-base);
      font-weight: 500;
      color: var(--text);
      margin-bottom: var(--space-xs);
    }
    .event-number { flex: none; color: var(--muted); font-variant-numeric: tabular-nums; }
    .event-name { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }

    .event-item .event-meta {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-sm);
      font-size: var(--text-xs);
      color: var(--muted);
    }

    .detail-panel {
      min-width: 0;
      overflow-wrap: anywhere;
      padding: var(--space-lg);
    }

    .detail-empty {
      text-align: center;
      padding: var(--space-xl);
      color: var(--muted);
      font-size: var(--text-base);
    }

    .detail-section {
      margin-bottom: var(--space-lg);
    }

    .detail-section h4 {
      font-size: var(--text-sm);
      font-weight: 600;
      text-transform: uppercase;
      color: var(--muted);
      margin: 0 0 8px 0;
      letter-spacing: 0.03em;
    }

    .detail-row {
      display: flex;
      justify-content: space-between;
      padding: var(--space-xs) 0;
      font-size: var(--text-base);
    }

    .detail-row .label { color: var(--muted); }
    .detail-row .value { color: var(--text); font-weight: 500; }

    .alert-member-list {
      display: flex;
      flex-direction: column;
      gap: var(--space-sm);
    }

    .alert-member-item {
      padding: var(--space-sm) var(--space-md);
      background: var(--bg-secondary);
      border-radius: var(--radius-md);
      font-size: var(--text-sm);
    }

    .alert-member-item .alert-title { font-weight: 500; }
    .alert-member-item .alert-meta { color: var(--muted); margin-top: var(--space-xs); }

    .timeline {
      display: flex;
      flex-direction: column;
      gap: var(--space-sm);
    }

    .timeline-item {
      display: flex;
      gap: var(--space-md);
      font-size: var(--text-sm);
    }

    .timeline-time {
      color: var(--muted);
      min-width: 140px;
      flex-shrink: 0;
    }

    .timeline-action {
      color: var(--text);
    }

    .timeline-note {
      color: var(--muted);
      font-style: italic;
    }

    .action-bar {
      display: flex;
      gap: var(--space-sm);
      flex-wrap: wrap;
      margin-top: var(--space-lg);
      padding-top: 16px;
      border-top: 1px solid var(--border);
    }

    .pagination {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: var(--space-md);
      padding: var(--space-sm) 0;
      border-top: 1px solid var(--border);
      flex-shrink: 0;
    }
    .event-list-info {
      font-size: var(--text-sm);
      color: var(--muted);
    }

    .loading {
      text-align: center;
      padding: var(--space-xl);
      color: var(--muted);
    }

    .error {
      text-align: center;
      padding: var(--space-xl);
      color: var(--danger);
    }

    .note-input {
      width: 100%;
      padding: var(--space-sm) var(--space-md);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      background: var(--card);
      color: var(--text);
      font-size: var(--text-base);
      resize: vertical;
      min-height: 60px;
      margin-top: var(--space-sm);
      box-sizing: border-box;
    }

    .note-input:focus {
      border-color: var(--border-strong);
      outline: none;
    }
  `];

  @state() private events: AlertEvent[] = [];
  @state() private stats: EventStats | null = null;
  @state() private mttr: MTTREntry | null = null;
  @state() private selectedEvent: AlertEvent | null = null;
  @state() private detailLoading = false;
  @state() private detailError = '';
  @state() private recordMore = false;
  @state() private eventMembers: AlertMember[] = [];
  @state() private eventLogs: EventLog[] = [];
  @state() private eventLogsError = '';
  @state() private loading = true;
  @state() private error: string | null = null;
  @state() private loadError: string | null = null;
  @state() private statsError = false;
  @state() private retryLoading = false;
  @state() private listLoading = false;
  @state() private activeListTab: EventGroup = 'active';
  @state() private filterSeverity = "all";
  @state() private filterSearch = "";
  @state() private noteText = "";
  @state() private savedNote: EventNoteState | null = null;
  private savedNoteKey: string | null = null;
  @state() private recoveryVerificationReason = "";
  @state() private actionLoading = false;
  @state() private showPostmortemForm = false;
  @state() private postmortemText = "";
  @state() private rcaLoading = false;
  @state() private rcaResult: { analysisIds: number[]; sessionKeys: string[]; investigationIds?: string[]; eventId: number } | null = null;
  @state() private eventsPage = 0;
  @state() private eventsTotal: number | null = null;
  @state() private permissions: Set<string> | null = null;
  private readonly eventsPageSize = 50;
  private searchTimer: number | null = null;
  private permissionsHandler = (event: Event) => {
    const perms = (event as CustomEvent<{ permissions?: string[] }>).detail?.permissions;
    if (Array.isArray(perms)) {
      this.permissions = new Set(perms);
      if (this.savedNoteKey !== this._eventNoteKey()) this._restoreEventNote();
    }
  };
  private get pendingNote() { return this.savedNote?.submission ?? null; }
  private get noteRetryReady() { return this.savedNote?.checked ?? false; }
  private get canManageEvents(): boolean {
    return hasSlidePermission(this.permissions, 'alert:manage');
  }
  private get hasUnsavedDrafts(): boolean {
    return Boolean(this.pendingNote || this.noteText.trim() || this.recoveryVerificationReason.trim() || this.postmortemText.trim());
  }
  private returnToList = (event?: KeyboardEvent) => {
    if (event) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const inEditable = event.composedPath().some((target) =>
        target instanceof HTMLDialogElement
        || target instanceof HTMLInputElement
        || target instanceof HTMLTextAreaElement
        || target instanceof HTMLSelectElement
        || (target instanceof HTMLElement && target.isContentEditable));
      if (inEditable || this.hasUnsavedDrafts) return;
    }
    if (this.canReturnToList) {
      event?.preventDefault();
      history.back();
      return;
    }
    if (this.eventId) return;
    const id = this.selectedEvent?.id;
    this._clearDetail();
    if (id !== undefined) void this.updateComplete.then(() => {
      if (!this.selectedEvent && !this.eventId) this._eventRow(String(id))?.focus({ preventScroll: true });
    });
  };
  override disconnectedCallback() {
    this.listRequest++; this.detailRequest++;
    this.listReadController?.abort();
    if (this.searchTimer !== null) { window.clearTimeout(this.searchTimer); this.searchTimer = null; }
    window.removeEventListener('keydown', this.returnToList);
    window.removeEventListener('slide-permissions-loaded', this.permissionsHandler);
    window.removeEventListener(EVENT_NOTE_CHANGED, this.eventNoteChanged);
    super.disconnectedCallback();
  }

  override connectedCallback() {
    super.connectedCallback();
    this.permissions = readCachedPermissions();
    window.addEventListener('keydown', this.returnToList);
    window.addEventListener('slide-permissions-loaded', this.permissionsHandler);
    window.addEventListener(EVENT_NOTE_CHANGED, this.eventNoteChanged);
    // Restore persisted RCA result
    try {
      const saved = localStorage.getItem('event_rca_result');
      if (saved) {
        const result = JSON.parse(saved);
        if (this._validRCAResult(result)) this.rcaResult = result;
        else localStorage.removeItem('event_rca_result');
      }
    } catch {
      try { localStorage.removeItem('event_rca_result'); } catch {}
    }
  }

  protected override willUpdate(changes: Map<string, unknown>) {
    if (!changes.has('eventId')) return;
    if (this.eventId) {
      this._clearDetail();
      this.detailLoading = true;
      return;
    }
    const location = readEventListReturn();
    const saved = history.state?.aggregateListReturn === location?.token ? location : undefined;
    if (!saved && !changes.get('eventId')) return;
    this._clearDetail();
    this.activeListTab = saved?.group ?? 'active';
    this.eventsPage = saved?.page ?? 0;
    this.filterSeverity = saved?.severity ?? 'all';
    this.filterSearch = saved?.search ?? '';
    this.listPosition = saved?.position;
    this.loadedListScope = '';
    this.loading = true;
  }

  protected override updated(changes: Map<string, unknown>) {
    if (!changes.has('eventId')) return;
    if (this.eventId) {
      this.listRequest++;
      this.listReadController?.abort();
      void this._readDetail(this.eventId);
    } else void this._loadEvents();
  }

  private _validRCAResult(value: any): value is NonNullable<typeof this.rcaResult> {
    return value !== null && typeof value === 'object' && value.success !== false
      && Number.isSafeInteger(value.eventId) && value.eventId > 0
      && Array.isArray(value.analysisIds) && value.analysisIds.every((id: unknown) => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)
      && Array.isArray(value.sessionKeys) && value.sessionKeys.every((key: unknown) => typeof key === 'string' && key.trim().length > 0)
      && (value.investigationIds === undefined || Array.isArray(value.investigationIds)
        && value.investigationIds.every((id: unknown) => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)))
      && (value.analysisIds.length > 0 || value.investigationIds?.length > 0);
  }

  private _saveRCAResult() {
    if (!this.rcaResult?.analysisIds.length) return;
    const { eventId, analysisIds, sessionKeys } = this.rcaResult;
    localStorage.setItem('event_rca_result', JSON.stringify({ eventId, analysisIds, sessionKeys }));
  }

  private _clearRCAResult() {
    this.rcaResult = null;
    localStorage.removeItem('event_rca_result');
  }

  private listRequest = 0;
  private listReadController?: AbortController;
  private loadedListScope = '';
  private listPosition?: EventListPosition;

  private get listScope() {
    return `${this.activeListTab}:${this.eventsPage}:${this.filterSeverity}:${this.filterSearch.trim()}`;
  }

  private get listPositionKey() {
    return JSON.stringify([this.listScope, this.filterSeverity, this.filterSearch]);
  }

  private _scheduleFilterReload(immediate = false) {
    if (this.searchTimer !== null) {
      window.clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    this.eventsPage = 0;
    if (immediate) {
      void this._loadEvents();
      return;
    }
    this.searchTimer = window.setTimeout(() => {
      this.searchTimer = null;
      void this._loadEvents();
    }, 250);
  }

  private _listScroller() {
    const root = this.getRootNode();
    const host = root instanceof ShadowRoot ? root.host : this;
    return host.closest('main.content') ?? document.scrollingElement;
  }

  private get canReturnToList() {
    const location = readEventListReturn();
    return location?.eventId === this.eventId && history.state?.aggregateEventReturn === location.token;
  }

  private _eventRow(id: string) {
    return Array.from(this.renderRoot.querySelectorAll<HTMLButtonElement>('button[data-event-id]'))
      .find(row => row.dataset.eventId === id);
  }

  private _captureListPosition(key: string): EventListPosition | undefined {
    const main = this._listScroller();
    const list = this.renderRoot?.querySelector<HTMLElement>('.event-list');
    if (!main || !list) return;
    const viewport = main.getBoundingClientRect();
    const listRect = list.getBoundingClientRect();
    const top = Math.max(viewport.top, listRect.top, 0);
    const bottom = Math.min(viewport.bottom, listRect.bottom, window.innerHeight);
    const row = Array.from(list.querySelectorAll<HTMLButtonElement>('button[data-event-id]')).find(button => {
      const rect = button.getBoundingClientRect();
      return rect.bottom > top && rect.top < bottom;
    });
    const rect = row?.getBoundingClientRect();
    return {
      key, mainTop: main.scrollTop, listTop: list.scrollTop,
      ...(rect && row?.dataset.eventId ? {
        row: { id: row.dataset.eventId, viewportTop: rect.top, listOffset: rect.top - listRect.top },
      } : {}),
    };
  }

  private _restoreListPosition(position: EventListPosition) {
    const main = this._listScroller();
    const list = this.renderRoot.querySelector<HTMLElement>('.event-list');
    if (!main || !list) return;
    const anchor = position.row;
    const row = anchor && this._eventRow(anchor.id);
    if (row && anchor) {
      list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - anchor.listOffset;
      main.scrollTop += row.getBoundingClientRect().top - anchor.viewportTop;
    } else {
      list.scrollTop = position.listTop;
      main.scrollTop = position.mainTop;
    }
    if (position.focusId) {
      const target = this._eventRow(position.focusId);
      if (!target) clearEventListReturn();
      (target ?? this.renderRoot.querySelector<HTMLInputElement>('input[aria-label="搜索全部可见事件"]'))
        ?.focus({ preventScroll: true });
    }
  }

  private async _readEventList(signal: AbortSignal) {
    const offset = this.eventsPage * this.eventsPageSize;
    const params = new URLSearchParams({
      limit: String(this.eventsPageSize),
      offset: String(offset),
    });
    if (this.filterSeverity !== 'all') params.set('severity', this.filterSeverity);
    if (this.filterSearch.trim()) params.set('keyword', this.filterSearch.trim());
    const statusParam = `status=${EVENT_GROUPS[this.activeListTab].status}`;
    const res = await authFetch(`${API_BASE}/alerts/events?${params.toString()}&${statusParam}`, { cache: 'no-store', signal });
    if (res.status === 401 || res.status === 403) throw new EventListAccessError('无权访问事件');
    if (!res.ok) throw new Error(`事件加载失败: ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data?.items ?? data)) throw new Error('事件返回格式异常');
    const total = data.total;
    return { items: data.items ?? data, total: Number.isSafeInteger(total) && total >= 0 ? total : null };
  }

  private async _readEventStats(signal: AbortSignal): Promise<EventStats> {
    const res = await authFetch(`${API_BASE}/alerts/events/stats`, { cache: 'no-store', signal });
    if (res.status === 401 || res.status === 403) throw new EventListAccessError('无权访问事件');
    if (!res.ok) throw new Error('事件统计读取失败');
    const stats: EventStats = await res.json();
    if (!stats || ![stats.total, stats.open, stats.investigating, stats.handled, stats.resolved, stats.closed]
      .every(count => Number.isSafeInteger(count) && count >= 0)
      || stats.total < stats.open + stats.investigating + stats.handled + stats.resolved + stats.closed)
      throw new Error('事件统计返回格式异常');
    return stats;
  }

  private async _readEventMttr(signal: AbortSignal): Promise<MTTREntry | null> {
    const res = await authFetch(`${API_BASE}/alerts/events/mttr`, { cache: 'no-store', signal });
    if (res.status === 401 || res.status === 403) throw new EventListAccessError('无权访问事件');
    return res.ok ? res.json() : null;
  }

  private async _loadEvents() {
    const request = ++this.listRequest;
    const scope = this.listScope;
    this.listReadController?.abort();
    const controller = this.listReadController = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(EVENT_READ_TIMEOUT)]);
    if (this.listPosition?.key !== this.listPositionKey) this.listPosition = undefined;
    this.retryLoading = true;
    this.listLoading = true;
    const restore = async (position?: EventListPosition) => {
      if (!position) return;
      await this.updateComplete;
      if (request === this.listRequest && position.key === this.listPositionKey
        && this.isConnected && !this.eventId && !this.selectedEvent) this._restoreListPosition(position);
    };
    const read = async <T>(operation: Promise<T>, apply: (result: PromiseSettledResult<T>) => void | Promise<void>) => {
      let result: PromiseSettledResult<T>;
      try { result = { status: 'fulfilled', value: await operation }; }
      catch (reason) { result = { status: 'rejected', reason }; }
      if (request !== this.listRequest) return;
      if (result.status === 'rejected' && result.reason instanceof EventListAccessError) {
        this.listRequest++;
        controller.abort();
        this.listPosition = undefined;
        clearEventListReturn();
        this.loadedListScope = '';
        this.events = [];
        this.eventsPage = 0;
        this.eventsTotal = null;
        this.stats = null;
        this.statsError = false;
        this.mttr = null;
        this._clearDetail();
        this.loadError = result.reason.message;
        this.loading = false;
        this.retryLoading = false;
        this.listLoading = false;
        return;
      }
      await apply(result);
    };
    await Promise.all([
      read(this._readEventList(signal), async list => {
        if (this.loadedListScope === scope) this.listPosition = this._captureListPosition(this.listPositionKey) ?? this.listPosition;
        const readable = list.status === 'fulfilled';
        this.loadError = readable ? null : list.reason?.name === 'TimeoutError' ? '事件读取超时，请重试。'
          : list.reason instanceof Error ? list.reason.message : '事件暂不可读';
        if (this.loadError) this._clearDetail();
        this.events = readable ? list.value.items : [];
        this.eventsTotal = readable ? list.value.total : null;
        this.loadedListScope = readable ? scope : '';
        if (this.eventsTotal !== null) {
          const lastPage = Math.max(0, Math.ceil(this.eventsTotal / this.eventsPageSize) - 1);
          if (this.eventsPage > lastPage) {
            if (this.listPosition?.focusId) clearEventListReturn();
            this.eventsPage = lastPage;
            await this._loadEvents();
            return;
          }
        }
        this.loading = false;
        this.listLoading = false;
        if (readable) {
          const position = this.listPosition;
          this.listPosition = undefined;
          await restore(position);
        }
      }),
      read(this._readEventStats(signal), async stats => {
        const position = this.loadedListScope === scope ? this._captureListPosition(this.listPositionKey) : undefined;
        this.stats = stats.status === 'fulfilled' ? stats.value : null;
        this.statsError = stats.status === 'rejected';
        this.loading = false;
        await restore(position);
      }),
      read(this._readEventMttr(signal), mttr => {
        this.mttr = mttr.status === 'fulfilled' ? mttr.value : null;
      }),
    ]);
    if (request === this.listRequest) {
      this.listReadController = undefined;
      this.retryLoading = false;
    }
  }

  private detailRequest = 0;
  private detailKey = '';

  private _resetDrafts() {
    this.noteText = '';
    this.savedNote = null;
    this.savedNoteKey = null;
    this.postmortemText = '';
    this.recoveryVerificationReason = '';
    this.showPostmortemForm = false;
    this.error = null;
  }

  private _clearDetail(detailError = '') {
    this.detailRequest++;
    this.detailKey = '';
    this.selectedEvent = null;
    this.eventMembers = [];
    this.eventLogs = [];
    this.detailError = detailError;
    this.detailLoading = false;
    this.recordMore = false;
    this._resetDrafts();
  }

  private _openListEvent(event: AlertEvent) {
    const eventId = readEventId(event.id);
    const position = this._captureListPosition(this.listPositionKey);
    const url = new URL(location.href);
    if (eventId && position && url.pathname === '/events' && ['aggregate', 'rules'].includes(url.searchParams.get('view') ?? '')) {
      const token = generateUUID();
      rememberEventListReturn({
        token, eventId, group: this.activeListTab, page: this.eventsPage,
        severity: this.filterSeverity, search: this.filterSearch,
        position: { ...position, focusId: String(eventId) },
      });
      history.replaceState({ ...history.state, aggregateListReturn: token }, '', url);
      history.pushState({ aggregateEventReturn: token }, '', eventDetailUrl(eventId));
      window.dispatchEvent(new PopStateEvent('popstate'));
    } else void this._selectEvent(event);
  }

  private async _selectEvent(event: AlertEvent) {
    const read = this._readDetail(event.id, event);
    if (this.isConnected) {
      await this.updateComplete;
      if (this.selectedEvent?.id === event.id) this.focusRecord();
    }
    await read;
  }

  private focusRecord() {
    const overview = this.renderRoot.querySelector<EventInvestigationRecord>('event-investigation-record');
    if (overview) overview.focusHeading();
    else this.renderRoot.querySelector<HTMLElement>('.record h3')?.focus({preventScroll:true});
  }

  private _denyDetail() {
    if (this.canReturnToList) clearEventListReturn();
    this._clearDetail('事件不可访问或已不存在。');
  }

  private async _readDetail(id: string | number, event?: AlertEvent) {
    const request = ++this.detailRequest;
    if (this.detailKey !== String(id)) {
      this._resetDrafts();
      this.recordMore = false;
    }
    this.detailKey = String(id);
    this.selectedEvent = event ?? null;
    if (this.savedNoteKey !== this._eventNoteKey()) this._restoreEventNote();
    this.eventMembers = [];
    this.eventLogs = [];
    this.eventLogsError = '';
    this.detailLoading = true;
    this.detailError = '';
    const detailRead = authFetch(`${API_BASE}/alerts/events/${id}`);
    const accessDenied = (response: Response) => {
      if (![401, 403, 404].includes(response.status)) return false;
      if (request === this.detailRequest) this._denyDetail();
      return true;
    };
    const logsRead: Promise<{ ok: true; logs: EventLog[] } | { ok: false; denied?: boolean }> = authFetch(`${API_BASE}/alerts/events/${id}/logs`)
      .then(async response => {
        if (accessDenied(response)) return { ok: false as const, denied: true };
        if (!response.ok) return { ok: false as const };
        const data = await response.json();
        return Array.isArray(data) ? { ok: true as const, logs: data } : { ok: false as const };
      })
      .catch(() => ({ ok: false as const }));
    try {
      const detailRes = await detailRead;
      if (request !== this.detailRequest) return;
      if (accessDenied(detailRes)) return;
      const detail = detailRes.ok ? await detailRes.json() : null;
      if (request !== this.detailRequest) return;
      if (!detail || String(detail.id) !== String(id)) throw new Error('EVENT_DETAIL_INVALID');
      this.eventMembers = Array.isArray(detail.alerts) ? detail.alerts : [];
      this.selectedEvent = {
        ...event, ...detail,
        alert_count: Array.isArray(detail.alerts) ? this.eventMembers.length : detail.alert_count ?? event?.alert_count,
      };
      if (this.eventId && this.isConnected) void this.updateComplete.then(() => {
        if (request === this.detailRequest) this.focusRecord();
      });
    } catch {
      if (request === this.detailRequest) this.detailError = '读取事件详情失败，请重试。';
      return;
    } finally {
      if (request === this.detailRequest) this.detailLoading = false;
    }
    const logsResult = await logsRead;
    if (request === this.detailRequest) {
      if (logsResult.ok) {
        this.eventLogs = logsResult.logs;
        this.eventLogsError = '';
      } else if (!('denied' in logsResult && logsResult.denied)) {
        this.eventLogs = [];
        this.eventLogsError = '操作记录读取失败，请重试。';
      }
    }
  }

  private async _action(action: () => Promise<void>) {
    if (this.archived || this.actionLoading) return;
    const request = this.detailRequest;
    this.error = null;
    this.actionLoading = true;
    try {
      await action();
      if (request !== this.detailRequest) return;
      if (!this.eventId) await this._loadEvents();
      if (request === this.detailRequest && this.selectedEvent) {
        await this._selectEvent(this.selectedEvent);
      }
    } catch (e: any) {
      if (request === this.detailRequest) this.error = e.message;
    } finally {
      this.actionLoading = false;
    }
  }

  private async _readMutationError(res: Response): Promise<string> {
    if (res.status === 401 || res.status === 403) {
      return '无权执行此操作（需要 alert:manage 或对应资源写权限），已保留当前草稿';
    }
    const body = await res.json().catch(() => null);
    return body?.error || `HTTP ${res.status}`;
  }

  private async _startInvestigation() {
    const eventId = this.selectedEvent?.id;
    if (!eventId) { this.error = "未选择事件"; return; }
    await this._action(async () => {
      const res = await authFetch(`${API_BASE}/alerts/events/${eventId}/investigate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note: "开始调查" }),
      });
      if (!res.ok) throw new Error(await this._readMutationError(res));
    });
  }

  private async _addNote() {
    const eventId = this.selectedEvent?.id;
    const scope = this._eventNoteKey();
    if (!eventId || !this.noteText.trim() || this.actionLoading) return;
    const actorId = currentUserId();
    if (!scope || actorId === null) {
      this.error = '请登录后提交备注，已保留当前草稿。';
      return;
    }
    if (eventNoteStates.get(scope)?.submission) return;
    const draft = this.noteText;
    await this._sendNote(scope, { eventId: String(eventId), actorId, draft, note: draft.trim(), key: generateUUID() });
  }

  private _eventNoteKey() {
    const actorId = currentUserId();
    const eventId = this.detailKey || this.selectedEvent?.id;
    return actorId && eventId ? `${actorId}:${eventId}` : null;
  }

  private eventNoteChanged = (event: Event) => {
    if ((event as CustomEvent<string>).detail === this._eventNoteKey()) this._restoreEventNote();
  };

  private _restoreEventNote() {
    const scope = this._eventNoteKey();
    this.savedNoteKey = scope;
    this.savedNote = scope ? eventNoteStates.get(scope) ?? null : null;
    this.noteText = this.savedNote?.draft ?? '';
  }

  private _saveEventNote(scope: string, state: EventNoteState) {
    if (state.submission || state.draft) eventNoteStates.set(scope, state);
    else eventNoteStates.delete(scope);
    if (scope === this._eventNoteKey()) this._restoreEventNote();
    window.dispatchEvent(new CustomEvent(EVENT_NOTE_CHANGED, { detail: scope }));
  }

  private _editNote(draft: string) {
    this.noteText = draft;
    const scope = this._eventNoteKey();
    const saved = scope ? eventNoteStates.get(scope) : undefined;
    if (scope && saved) this._saveEventNote(scope, { ...saved, draft });
  }

  private async _checkPendingNote() {
    const pending = this.pendingNote;
    const scope = this._eventNoteKey();
    if (!scope || !pending || this.actionLoading || this.savedNote?.sending || currentUserId() !== pending.actorId) return;
    const request = this.detailRequest;
    const current = () => request === this.detailRequest && scope === this._eventNoteKey() && this.pendingNote === pending;
    const allowRetry = () => {
      const saved = eventNoteStates.get(scope);
      if (saved?.submission === pending) this._saveEventNote(scope, { ...saved, checked: true });
    };
    this.actionLoading = true;
    this.error = null;
    try {
      const response = await authFetch(`${API_BASE}/alerts/events/${pending.eventId}/logs`, {
        cache: 'no-store', signal: AbortSignal.timeout(EVENT_READ_TIMEOUT),
      });
      if (!response.ok) throw new Error(await this._readMutationError(response));
      const logs: EventLog[] = await response.json();
      if (!Array.isArray(logs)) throw new Error('操作记录返回格式异常');
      if (!current()) return;
      this.eventLogs = logs;
      this.eventLogsError = '';
      const confirmed = logs.some(log => {
        if (log?.action !== 'note_added' || log.actor_id !== pending.actorId) return false;
        const details = eventLogDetails(log);
        return details?.client_request_id === pending.key && details.note === pending.note;
      });
      if (confirmed) this._completeNote(scope, pending, true);
      else allowRetry();
    } catch (error) {
      if (current()) {
        allowRetry();
        this.error = `上次备注仍未确认：${error instanceof Error ? error.message : '操作记录读取失败'}`;
      }
    } finally {
      this.actionLoading = false;
    }
  }

  private async _retryPendingNote() {
    const pending = this.pendingNote;
    const scope = this._eventNoteKey();
    if (!scope || !this.noteRetryReady || !pending || this.actionLoading) return;
    if (currentUserId() !== pending.actorId) {
      this.error = '请使用原提交账号核对或重试备注。';
      return;
    }
    await this._sendNote(scope, pending);
  }

  private _completeNote(scope: string, submission: EventNoteSubmission, confirmedEarlier: boolean) {
    const saved = eventNoteStates.get(scope);
    if (saved?.submission !== submission) return;
    const draft = saved.draft === submission.draft ? '' : saved.draft;
    this._saveEventNote(scope, { submission: null, draft, sending: false, checked: false });
    if (scope === this._eventNoteKey()) showToast(confirmedEarlier ? '已确认此前备注提交' : '备注已添加', 'success');
  }

  private async _sendNote(scope: string, submission: EventNoteSubmission) {
    const { eventId, key, note } = submission;
    const previous = eventNoteStates.get(scope);
    if (previous?.sending) return;
    const retry = previous?.submission === submission;
    this._saveEventNote(scope, { submission, draft: this.noteText, sending: true, checked: false });
    const rejected = () => {
      const saved = eventNoteStates.get(scope);
      if (saved?.submission === submission) this._saveEventNote(scope, {
        ...saved, submission: retry ? submission : null, sending: false, checked: retry,
      });
    };
    const unknown = () => {
      const saved = eventNoteStates.get(scope);
      if (saved?.submission === submission) this._saveEventNote(scope, { ...saved, sending: false });
      return new Error('备注提交回执未知，请先核对操作记录。');
    };
    await this._action(async () => {
      if (scope !== this._eventNoteKey()) {
        rejected();
        throw new Error('请使用原提交账号提交或重试备注。');
      }
      let res: Response;
      try {
        res = await authFetch(`${API_BASE}/alerts/events/${eventId}/note`, {
          method: "POST",
          refreshAccess: false,
          headers: { "Content-Type": "application/json", "Idempotency-Key": key },
          body: JSON.stringify({ note }),
          signal: AbortSignal.timeout(EVENT_READ_TIMEOUT),
        });
      } catch {
        throw unknown();
      }
      if (res.status >= 500 || res.status === 408) throw unknown();
      if (!res.ok) {
        rejected();
        throw new Error(await this._readMutationError(res));
      }
      const result = await res.json().catch(() => null);
      if (result?.success === false) {
        rejected();
        throw new Error(result.error || '保存失败');
      }
      if (result?.success !== true) throw unknown();
      this._completeNote(scope, submission, result.deduplicated === true);
    });
  }

  private _navigateToChat(sessionKey: string) {
    window.dispatchEvent(new CustomEvent("slide-navigate", {
      detail: { tab: "chat", session: sessionKey },
    }));
  }

  private async _triggerRCA() {
    if (this.archived || this.rcaLoading) return;
    const eventId = this.selectedEvent?.id;
    if (!eventId) { this.error = "未选择事件"; return; }
    const request = this.detailRequest;
    this.rcaLoading = true;
    this.rcaResult = null;
    this.error = null;
    try {
      localStorage.removeItem('event_rca_result');
      const res = await authFetch(`${API_BASE}/alerts/events/${eventId}/rca`, {
        method: "POST",
      });
      if (!res.ok) throw new Error(await this._readMutationError(res));
      const data = await res.json();
      if (request !== this.detailRequest) return;
      const result = { ...data, eventId: Number(eventId) };
      if (!this._validRCAResult(result)) throw new Error(data?.error || '根因分析失败，未返回有效分析结果');
      this.rcaResult = result;
      this._saveRCAResult();
    } catch (e: any) {
      if (request === this.detailRequest) this.error = e.message;
    } finally {
      this.rcaLoading = false;
    }
  }

  private async _resolveEvent() {
    const eventId = this.selectedEvent?.id;
    if (!eventId) { this.error = "未选择事件"; return; }
    await this._action(async () => {
      const res = await authFetch(`${API_BASE}/alerts/events/${eventId}/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resolution_notes: "已解决" }),
      });
      if (!res.ok) throw new Error(await this._readMutationError(res));
    });
  }

  private async _closeEvent() {
    const eventId = this.selectedEvent?.id;
    if (!eventId) { this.error = "未选择事件"; return; }
    await this._action(async () => {
      const res = await authFetch(`${API_BASE}/alerts/events/${eventId}/close`, {
        method: "POST",
      });
      if (!res.ok) throw new Error(await this._readMutationError(res));
    });
  }

  private async _verifyRecovery() {
    const eventId = this.selectedEvent?.id;
    const draft = this.recoveryVerificationReason;
    const reason = draft.trim();
    if (!eventId || !reason) return;
    const request = this.detailRequest;
    await this._action(async () => {
      const res = await authFetch(`${API_BASE}/alerts/events/${eventId}/verify-recovery`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason }),
      });
      if (!res.ok) throw new Error(await this._readMutationError(res));
      if (request === this.detailRequest && String(this.selectedEvent?.id) === String(eventId)) {
        if (this.recoveryVerificationReason === draft) this.recoveryVerificationReason = '';
        showToast('人工恢复确认已记录，可以关闭事件', 'success');
      }
    });
  }

  private async _addPostmortem() {
    const eventId = this.selectedEvent?.id;
    if (!eventId || !this.postmortemText.trim()) return;
    const request = this.detailRequest;
    const draft = this.postmortemText;
    const postmortem = draft.trim();
    await this._action(async () => {
      const res = await authFetch(`${API_BASE}/alerts/events/${eventId}/postmortem`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ postmortem }),
      });
      if (!res.ok) throw new Error(await this._readMutationError(res));
      const result = await res.json();
      if (result.success === false) throw new Error(result.error || "保存失败");
      if (request === this.detailRequest && String(this.selectedEvent?.id) === String(eventId) && this.postmortemText === draft) {
        this.postmortemText = "";
        this.showPostmortemForm = false;
      }
    });
  }

  private _getFilteredEvents(): AlertEvent[] {
    if (this.loadedListScope === this.listScope) return this.events;
    let result = this.events;
    if (this.filterSeverity !== "all") {
      result = result.filter((e) => e.severity === this.filterSeverity);
    }
    if (this.filterSearch.trim()) {
      const q = this.filterSearch.trim().toLowerCase();
      result = result.filter((e) =>
        `#${e.id}`.includes(q) ||
        e.title.toLowerCase().includes(q) ||
        (e.description && e.description.toLowerCase().includes(q)) ||
        (e.root_cause && e.root_cause.toLowerCase().includes(q)) ||
        eventTarget(e).toLowerCase().includes(q)
      );
    }
    return result;
  }

  private _statusLabel(status: string): string {
    const labelMap: Record<string, string> = {
      open: "开放",
      investigating: "调查中",
      handled: "已处理",
      resolved: "已解决",
      closed: "已关闭",
      reviewed: "已审阅（历史）",
    };
    return labelMap[status] || `未归类（${status || '空状态'}）`;
  }

  private _statusBadge(status: string) {
    const variantMap: Record<string, string> = {
      open: "warn",
      investigating: "info",
      handled: "muted",
      resolved: "ok",
      closed: "muted",
    };
    return html`<app-badge variant=${variantMap[status] || "muted"}>${this._statusLabel(status)}</app-badge>`;
  }

  private _formatLogEntry(log: EventLog): { title: string; summary: string; actor: string; raw?: string } {
    const actor = log.actor?.trim() || '系统';
    const parsed = eventLogDetails(log);
    const raw = log.note && parsed ? JSON.stringify(parsed, null, 2) : undefined;
    if (log.action === 'status_changed') {
      const fromText = parsed?.from ? this._statusLabel(String(parsed.from)) : '原状态';
      const toText = parsed?.to ? this._statusLabel(String(parsed.to)) : '新状态';
      if (parsed?.action === 'manual_recovery_confirmed') {
        return { title: '人工确认恢复', summary: `依据：${parsed.reason || '未填写'}`, actor, raw };
      }
      if (parsed?.action === 'investigation_started') {
        return { title: '接手处理', summary: `状态由「${fromText}」转为「${toText}」`, actor, raw };
      }
      if (parsed?.action === 'trigger_manually_closed') {
        return { title: '手动关闭模板事件', summary: `状态由「${fromText}」转为「${toText}」`, actor, raw };
      }
      const noteDetail = parsed?.resolution_notes ? `（${parsed.resolution_notes}）` : '';
      return { title: '状态变更', summary: `${fromText} → ${toText}${noteDetail}`, actor, raw };
    }
    if (log.action === 'resolved') {
      return { title: '事件已解决', summary: parsed?.resolution_notes ? String(parsed.resolution_notes) : '事件已标记解决', actor, raw };
    }
    if (log.action === 'note_added') {
      if (typeof parsed?.note === 'string') return { title: '添加备注', summary: parsed.note, actor, raw };
      if (parsed?.action === 'assigned') return { title: '指派处理人', summary: `已分配给用户 #${parsed.user_id ?? ''}`, actor, raw };
      if (parsed?.action === 'rca_triggered') return { title: '发起 AI 根因分析', summary: `关联分析 ${(parsed.investigation_ids?.length ?? 0) + (parsed.analysis_ids?.length ?? 0)} 项`, actor, raw };
      if (parsed?.action === 'updated') return { title: '更新事件信息', summary: '已更新事件属性', actor, raw };
      if (parsed?.action === 'trigger_acknowledged') return { title: '确认模板告警', summary: parsed.reason ? String(parsed.reason) : '已确认规则触发记录', actor, raw };
      return { title: '处理备注', summary: log.note || '已记录操作', actor, raw };
    }
    if (log.action === 'postmortem_added') {
      const text = typeof parsed?.postmortem === 'string' ? parsed.postmortem : (log.note || '');
      return { title: '添加复盘总结', summary: text, actor, raw };
    }
    return { title: log.action, summary: log.note || '', actor, raw };
  }

  private _severityColor(severity: string): string {
    const colors: Record<string, string> = {
      info: "var(--info, #3b82f6)",
      warning: "var(--warn, #f59e0b)",
      error: "var(--danger, #ef4444)",
      critical: "var(--danger)",
      p0: "var(--danger)",
    };
    return colors[severity] || "var(--muted)";
  }

  private _renderPagination() {
    if (this.eventsTotal === null) return nothing;
    const totalPages = Math.max(1, Math.ceil(this.eventsTotal / this.eventsPageSize));
    if (totalPages <= 1) return html``;
    return html`
      <div class="pagination">
        <button class="btn" ?disabled=${this.listLoading || this.eventsPage === 0} @click=${() => { this.eventsPage--; this._loadEvents(); }}>← 上一页</button>
        <span class="event-list-info">第 ${this.eventsPage + 1}/${totalPages} 页</span>
        <button class="btn" ?disabled=${this.listLoading || this.eventsPage >= totalPages - 1} @click=${() => { this.eventsPage++; this._loadEvents(); }}>下一页 →</button>
      </div>`;
  }

  private _formatTime(dateStr: string): string {
    try {
      return new Date(dateStr).toLocaleString("zh-CN");
    } catch {
      return dateStr;
    }
  }

  override render() {
    if (this.eventId || this.selectedEvent || this.detailError) return this._renderRecord();
    if (this.loading) {
      return html`<div class="page"><button class="btn" disabled aria-label="刷新事件">正在加载事件</button><div role="status" class="loading" style="flex-direction:column;gap:16px;">
          <div style="display:grid;grid-template-columns:repeat(6,1fr);gap:var(--space-md);width:100%;">
            <div class="skeleton-stat" style="width:100%;height:70px;"></div>
            <div class="skeleton-stat" style="width:100%;height:70px;"></div>
            <div class="skeleton-stat" style="width:100%;height:70px;"></div>
            <div class="skeleton-stat" style="width:100%;height:70px;"></div>
            <div class="skeleton-stat" style="width:100%;height:70px;"></div>
            <div class="skeleton-stat" style="width:100%;height:70px;"></div>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:var(--space-md);width:100%;">
            <div class="skeleton-block" style="height:300px;"></div>
            <div class="skeleton-block" style="height:300px;"></div>
          </div>
        </div></div>`;
    }

    const filtered = this._getFilteredEvents();

    return html`
      <div class="page">
        ${this.detailError ? html`<p class="error" role="alert">${this.detailError}</p>` : nothing}
        ${this.loadError ? html`<div class="error" role="alert">加载失败: ${this.loadError}
          <button class="btn btn-refresh" ?disabled=${this.retryLoading} @click=${this._loadEvents}>${this.retryLoading ? '重试中...' : '重试加载'}</button>
        </div>` : nothing}
        ${this.error ? html`<div class="error" role="alert">操作失败: ${this.error}</div>` : nothing}
        <div class="page-top">
        <div class="header"><button class="btn btn-refresh" aria-label="刷新事件" ?disabled=${this.retryLoading} @click=${this._loadEvents}>${this.retryLoading ? '刷新中...' : '刷新事件'}</button></div>

        ${this._renderStats()}
        ${this.statsError ? html`<p class="scope-note" role="status">全局统计暂不可读，可通过「刷新事件」重试。</p>` : nothing}
        <p class="scope-note">统计和分组覆盖当前账号可查看的全部时间。全局总计包含活跃、已解决或关闭、历史未归类三组。</p>
        ${this._renderGroups()}
        ${this.activeListTab === 'other' ? html`<p class="scope-note">这里保留未归入活跃或已解决的历史状态，可按事件编号打开原记录核对。</p>` : nothing}

        <p class="scope-note">搜索和严重度在全部可见事件中筛选；分页总数为当前条件下的可见记录数。</p>
        <div class="filter-bar">
          <div class="search-bar">
            <input
              type="text"
              aria-label="搜索全部可见事件"
              placeholder="跨页搜索编号、标题、目标或根因"
              .value=${this.filterSearch}
              @input=${(e: Event) => {
                this.filterSearch = (e.target as HTMLInputElement).value;
                this._scheduleFilterReload(false);
              }}
              @keydown=${(e: KeyboardEvent) => {
                if (e.key === 'Enter') this._scheduleFilterReload(true);
              }}
            />
          </div>
          <select aria-label="严重度筛选" .value=${this.filterSeverity} @change=${(e: Event) => {
            this.filterSeverity = (e.target as HTMLSelectElement).value;
            this._scheduleFilterReload(true);
          }}>
            <option value="all">全部严重度</option>
            ${ALERT_LEVELS.map(level => html`<option value=${level} ?selected=${this.filterSeverity === level}>${alertLevelLabel(level)}</option>`)}
          </select>
          <span class="event-list-info" role="status">
            ${this.listLoading ? (this.loadedListScope ? '正在加载事件…' : '正在加载事件') : this.loadError ? nothing : html`
              本页命中 ${filtered.length} 条 · ${this.eventsTotal === null ? '当前状态总量未知' : `当前状态可见事件共 ${this.eventsTotal} 条`}
            `}
          </span>
        </div>
        </div>

        ${!this.loadedListScope.startsWith(`${this.activeListTab}:`) || this.events.length === 0
          ? this.listLoading && !this.loadedListScope ? html`<div class="skeleton-block" style="height:300px" aria-hidden="true"></div>`
            : this.loadError || this.listLoading ? nothing : html`
              <div class="empty-state">
                <div class="empty-icon">${this.activeListTab === 'resolved' ? renderIcon('check-circle') : renderIcon('triangle-alert')}</div>
                <div>${{active: '暂无活跃事件', resolved: '没有已解决事件', other: '暂无历史未归类事件'}[this.activeListTab]}</div>
                ${this.activeListTab === 'resolved' ? html`<div style="font-size:var(--text-sm);margin-top:var(--space-sm);">此分组包含已解决和已关闭事件</div>` : nothing}
              </div>
            `
          : html`
              <div class="main-layout">
                <div class="panel">
                  <div class="panel-header">事件列表</div>
                  <div class="event-list" aria-busy=${this.listLoading}>
                    ${filtered.length === 0
                      ? html`<div class="detail-empty">暂无匹配的事件</div>`
                      : filtered.map((event) => html`
                          <button type="button" data-event-id=${event.id} aria-label=${`查看事件 #${event.id} 详情`} aria-description=${event.title}
                            aria-disabled=${this.listLoading}
                            class="event-item ${this.selectedEvent?.id === event.id ? "selected" : ""}"
                            @click=${() => { if (!this.listLoading) this._openListEvent(event); }}
                          >
                            <div class="event-title">
                              <span class="event-number">#${event.id}</span>
                              <span class="event-name" title=${event.title}>${event.title}</span>
                            </div>
                            <div class="event-meta">
                              ${this._statusBadge(event.status)}
                              <app-badge variant=${alertLevelVariant(event.severity)}>${alertLevelLabel(event.severity)}</app-badge>
                              ${event.alert_count != null ? html`<span>${event.alert_count} 条告警</span>` : nothing}
                              <span>${eventTarget(event)}</span>
                              <span>${this._formatTime(event.created_at)}</span>
                            </div>
                          </button>
                        `)}
                  </div>
                  ${this._renderPagination()}
                </div>

              </div>
            `}
      </div>
    `;
  }

  private _renderRecord() {
    const event = this.selectedEvent;
    const origin = workspaceReturnTo(this.returnTo);
    const workspace = origin && new URL(origin,location.origin).pathname === '/workbench' ? origin : null;
    const from = origin && new URL(origin, location.origin);
    const listHref = from && from.pathname === '/events' && !from.searchParams.has('eventId') && !from.searchParams.has('hertzbeat')
      ? origin! : this.archived ? '/events?view=aggregate&eventSource=archive' : '/events?view=aggregate';
    const returnLabel = workspace && new URL(workspace,location.origin).searchParams.has('investigation') ? '返回调查' : '返回工作台';
    const historical = !!event && !['open', 'investigating', 'handled', 'resolved', 'closed'].includes(event.status);
    const template = !historical && event?.source_type === 'template-trigger';
    return html`<section class="record" aria-label="事件详情">
      <nav class="record-nav" aria-label="返回">
        ${!this.eventId || this.canReturnToList
          ? html`<button class="btn" @click=${() => this.returnToList()}>返回事件列表</button>`
          : html`<a class="btn" href=${listHref}>返回事件列表</a>`}
        ${workspace ? html`<a class="btn" href=${workspace} @click=${(e: MouseEvent) => returnToWorkbench(e, workspace)}>${returnLabel}</a>` : nothing}
      </nav>
      ${this.archived && event ? html`<p class="scope-note" role="status">迁移前的 Slide 历史归档记录（只读），不可修改状态、添加备注、发起根因分析或删除。</p>` : nothing}
      ${this.detailLoading && !event ? html`<p role="status">正在读取事件 #${this.eventId}…</p>` : nothing}
      ${this.error ? html`<div class="error" role="alert">操作失败: ${this.error}</div>` : nothing}
      ${this.detailError ? html`<p role="alert" class="error">${this.detailError}
        ${this.detailError.startsWith('读取') ? html`<button class="btn" @click=${() => void this._readDetail(event?.id ?? this.eventId, event ?? undefined)}>重试</button>` : nothing}</p>` : nothing}
      ${event ? html`${this.canViewInvestigations && !historical ? keyed(event.id,html`<div class="record-overview">
        <div class="record-status" role="region" aria-label="事件状态总览">
          <span>对象 ${eventTarget(event)}</span>
          <span>严重度 <app-badge variant=${alertLevelVariant(event.severity)}>${alertLevelLabel(event.severity)}</app-badge></span>
          <span>聚合事件阶段 ${this._statusBadge(event.status)}</span>
          <span>发生于 ${this._formatTime(event.created_at)}</span>
        </div>
        <event-investigation-record .event=${event} .lookup=${true} .full=${true} .allowStart=${!this.archived} .archived=${this.archived}
          @template-event-closed=${() => void this._action(async () => {})}
          @event-investigation-denied=${() => this._denyDetail()}></event-investigation-record>
      </div>`) : html`<app-card><span slot="header">事件详情</span>
        <h3 tabindex="-1">事件 #${event.id}：${eventDisplayTitle(event)}</h3>
        <div class="record-status">
          <span>事件处理 ${this._statusBadge(event.status)}</span>
          <span>严重度 <app-badge variant=${alertLevelVariant(event.severity)}>${alertLevelLabel(event.severity)}</app-badge></span>
          ${event.source_type !== 'template-trigger' ? html`<span>恢复确认 <app-badge variant="muted">${event.verification_passed_at ? '已人工确认' : '待核对'}</app-badge></span>` : nothing}
        </div>
        <p class="record-meta">发生于 ${this._formatTime(event.created_at)}
          ${event.alert_count != null ? html` · ${event.alert_count} 条关联告警` : nothing}
           · ${eventTarget(event)}</p>
        ${historical ? nothing : html`<template-event-evidence .eventId=${Number(event.id)} .compact=${template} .allowClose=${template && !this.archived} .archived=${this.archived}
          @template-event-closed=${() => void this._action(async () => {})}></template-event-evidence>`}
        ${event.source_type !== 'template-trigger' ? html`<button class="btn" @click=${() => this.renderRoot.querySelector<HTMLElement>('.detail-panel')?.scrollIntoView({block:'start'})}>${historical || this.archived ? '查看事件记录' : '查看事件记录与操作'}</button>` : nothing}
      </app-card>`}${template ? html`<details class="record-more" ?open=${this.recordMore}
        @toggle=${(e:Event) => {this.recordMore = (e.target as HTMLDetailsElement).open;}}>
        <summary>${this.archived ? '更多事件记录' : '更多事件记录与操作'}</summary>
        ${this.canViewInvestigations && this.recordMore ? keyed(event.status, html`<template-event-evidence
          .eventId=${Number(event.id)} .compact=${true} .archived=${this.archived}></template-event-evidence>`) : nothing}
        ${this._renderDetail()}</details>` : this._renderDetail()}` : nothing}
    </section>`;
  }

  private _renderStats() {
    const avgMttr = this.mttr?.total_resolved === 0 ? null : this.mttr?.avg_mttr_minutes ?? this.stats?.avg_resolution_time ?? null;
    return html`
      <div class="stats-row">
        <stat-card label="可见事件总计" .value=${String(this.stats?.total ?? '未知')} hint="全部时间 · 所有状态"></stat-card>
        <stat-card label="开放" .value=${String(this.stats?.open ?? '未知')} variant="danger"></stat-card>
        <stat-card label="调查中" .value=${String(this.stats?.investigating ?? '未知')} variant="warn"></stat-card>
        <stat-card label="已处理" .value=${String(this.stats?.handled ?? '未知')}></stat-card>
        <stat-card label="已解决" .value=${String(this.stats?.resolved ?? '未知')} variant="ok"></stat-card>
        <stat-card label="已关闭" .value=${String(this.stats?.closed ?? '未知')} variant="muted"></stat-card>
        <stat-card label="平均 MTTR（分钟）" .value=${avgMttr === null ? '—' : String(Math.round(avgMttr))} hint="有解决时间的已结束事件"></stat-card>
      </div>
    `;
  }

  private _renderGroups() {
    const stats = this.stats;
    const active = stats ? stats.open + stats.investigating + stats.handled : null;
    const resolved = stats ? stats.resolved + stats.closed : null;
    const other = stats ? stats.total - (active ?? 0) - (resolved ?? 0) : null;
    const counts = { active, resolved, other };
    const groups: EventGroup[] = ['active', 'resolved', 'other'];
    return html`<div class="groups" role="group" aria-label="事件状态分组">
      ${groups.map(group => html`
        <button type="button" class="tab ${this.activeListTab === group ? 'active' : ''}"
          aria-pressed=${this.activeListTab === group}
          @click=${() => { this.activeListTab = group; this.eventsPage = 0; void this._loadEvents(); }}>
          ${EVENT_GROUPS[group].label}
          <app-badge variant=${this.activeListTab === group ? 'info' : 'muted'}>${counts[group] ?? '未知'}</app-badge>
        </button>
      `)}
    </div>`;
  }

  private _renderDetail() {
    const e = this.selectedEvent!;
    const assigneeName = typeof e.assignee === 'string' ? e.assignee.trim() : '';
    const assigneeId = e.assigned_to ?? 0;
    const assignee = assigneeName || (Number.isSafeInteger(assigneeId) && assigneeId > 0 ? `用户 #${assigneeId}` : '未分配');
    return html`
      <div class="detail-panel">
        <div class="detail-section">
          <h4>基本信息</h4>
          <div class="detail-row"><span class="label">标题</span><span class="value">${e.title}</span></div>
          <div class="detail-row"><span class="label">状态</span><span class="value">${this._statusBadge(e.status)}</span></div>
          <div class="detail-row"><span class="label">严重度</span><span class="value" style="color: ${this._severityColor(e.severity)}">${alertLevelLabel(e.severity)}</span></div>
          <div class="detail-row"><span class="label">告警数</span><span class="value">${e.alert_count ?? '未知'}</span></div>
          <div class="detail-row"><span class="label">目标</span><span class="value">${eventTarget(e)}</span></div>
          <div class="detail-row"><span class="label">负责人</span><span class="value">${assignee}</span></div>
          <div class="detail-row"><span class="label">创建时间</span><span class="value">${this._formatTime(e.created_at)}</span></div>
          ${e.verification_passed_at ? html`
            <div class="detail-row"><span class="label">人工恢复确认</span><span class="value">${this._formatTime(e.verification_passed_at)}</span></div>
            <div class="detail-row"><span class="label">确认人 ID</span><span class="value">${e.verification_actor_id ?? "历史记录未提供"}</span></div>
            <div class="detail-row"><span class="label">确认依据</span><span class="value">${e.verification_reason || "历史记录未提供"}</span></div>
          ` : nothing}
          ${e.status === "resolved" || e.verification_passed_at ? html`<div class="detail-row"><span class="label">确认含义</span><span class="value">人工确认不代表客观指标观察窗验证通过。</span></div>` : nothing}
          ${e.root_cause ? html`<div class="detail-row"><span class="label">根因</span><span class="value">${e.root_cause}</span></div>` : nothing}
        </div>

        ${this.eventMembers.length > 0 ? html`
          <div class="detail-section">
            <h4>关联告警 (${this.eventMembers.length})</h4>
            <div class="alert-member-list">
              ${this.eventMembers.map((m) => html`
                <div class="alert-member-item">
                  <div class="alert-title">${m.title}</div>
                  <div class="alert-meta">
                    ${m.level.toUpperCase()} · ${m.metric_name} = ${m.metric_value} · ${this._formatTime(m.created_at)}
                  </div>
                </div>
              `)}
            </div>
          </div>
        ` : nothing}

        <div class="detail-section">
          <h4>操作记录</h4>
          ${this.eventLogsError ? html`
            <p class="error" role="alert">${this.eventLogsError}
              <button class="btn" type="button" @click=${() => void this._readDetail(e.id, e)}>重试</button>
            </p>
          ` : this.eventLogs.length > 0 ? html`
            <div class="timeline">
              ${this.eventLogs.map((log) => {
                const entry = this._formatLogEntry(log);
                return html`
                  <div class="timeline-item">
                    <span class="timeline-time">${this._formatTime(log.created_at)}</span>
                    <span class="timeline-action">${entry.title} · 操作人：${entry.actor}</span>
                    ${entry.summary ? html`<span class="timeline-note">${entry.summary}</span>` : nothing}
                    ${entry.raw ? html`<details style="font-size:var(--text-xs);color:var(--muted);margin-top:4px;"><summary>技术详情</summary><pre style="margin:4px 0 0;white-space:pre-wrap;">${entry.raw}</pre></details>` : nothing}
                  </div>
                `;
              })}
            </div>
          ` : html`<p class="muted">暂无操作记录</p>`}
        </div>

        ${!this.archived && ['open', 'investigating', 'handled', 'resolved'].includes(e.status) ? (() => {
          const readOnly = this.permissions !== null && !this.canManageEvents;
          const gateTitle = readOnly ? '需要事件管理权限（alert:manage）' : '';
          return html`
          ${readOnly ? html`<p class="scope-note" role="status">当前账号仅具备事件只读权限（缺少 alert:manage），不可修改状态、发起分析或提交备注。</p>` : nothing}
          <div class="action-bar">
            ${e.status === "open" ? html`<button class="btn btn-primary" title=${gateTitle} @click=${this._startInvestigation} ?disabled=${this.actionLoading || readOnly}>接手处理（标记调查中）</button>` : nothing}
            <button class="btn" title=${gateTitle} @click=${this._triggerRCA} ?disabled=${this.rcaLoading || readOnly} style="border-color:var(--accent);color:var(--accent-text);">${this.rcaLoading ? "分析中..." : "AI 根因分析"}</button>
            ${this.rcaResult && this.rcaResult.eventId === Number(this.selectedEvent?.id) ? html`
              <span style="font-size:12px;color:var(--ok);margin-left:8px;">已触发 ${this.rcaResult.analysisIds.length + (this.rcaResult.investigationIds?.length ?? 0)} 个分析</span>
              ${this.rcaResult.sessionKeys.map((sk: string) => html`
                <a href="#" @click=${(e: Event) => { e.preventDefault(); this._navigateToChat(sk); }} style="font-size:11px;color:var(--accent-text);margin-left:4px;">查看 →</a>
              `)}
              ${this.rcaResult.investigationIds?.map(id => html`<a class="btn" href=${`/workbench?investigation=${id}`}>打开调查</a>`)}
              <button class="btn" style="font-size:var(--text-xs);margin-left:var(--space-sm);padding:var(--space-xs) var(--space-sm);" @click=${this._clearRCAResult}>清除</button>
            ` : nothing}
            <button class="btn" title=${gateTitle} @click=${() => { this.showPostmortemForm = !this.showPostmortemForm; }} ?disabled=${this.actionLoading || readOnly}>添加复盘</button>
            ${e.source_type!=='template-trigger' && ["open", "investigating", "handled"].includes(e.status) ? html`<button class="btn btn-primary" title=${gateTitle} @click=${this._resolveEvent} ?disabled=${this.actionLoading || readOnly}>标记解决</button>` : nothing}
            ${e.status === "resolved" && !e.verification_passed_at ? html`
              <textarea
                class="note-input"
                aria-label="人工恢复确认依据"
                maxlength="1024"
                ?readonly=${readOnly}
                placeholder=${readOnly ? '仅具备只读权限，不可填写恢复确认' : '填写人工检查的依据、结果与原因后确认恢复'}
                .value=${this.recoveryVerificationReason}
                @input=${(event: Event) => { this.recoveryVerificationReason = (event.target as HTMLTextAreaElement).value; }}
              ></textarea>
              <button class="btn-primary" title=${gateTitle} @click=${this._verifyRecovery} .disabled=${this.actionLoading || readOnly || !this.recoveryVerificationReason.trim()}>人工确认恢复</button>
            ` : nothing}
            ${e.status === "resolved" && e.verification_passed_at ? html`<button class="btn-primary btn-danger" title=${gateTitle} @click=${this._closeEvent} ?disabled=${this.actionLoading || readOnly}>关闭事件</button>` : nothing}
          </div>
          <div class="action-bar" style="border-top: none; padding-top: 0; margin-top: var(--space-sm);">
            <textarea
              class="note-input"
              aria-label="事件备注"
              ?readonly=${readOnly}
              placeholder=${readOnly ? '仅具备只读权限，不可添加备注' : '添加备注...'}
              .value=${this.noteText}
              @input=${(e: Event) => this._editNote((e.target as HTMLTextAreaElement).value)}
            ></textarea>
            ${this.pendingNote ? html`
              <button class="btn" type="button" @click=${this._checkPendingNote} ?disabled=${this.actionLoading || this.savedNote?.sending}>核对上次备注</button>
              ${this.noteRetryReady ? html`<button class="btn" type="button" title=${gateTitle}
                @click=${this._retryPendingNote} ?disabled=${this.actionLoading || readOnly}>重试原备注</button>` : nothing}
              <span class="scope-note" role="status">${this.savedNote?.sending ? '正在提交原备注。'
                : this.noteRetryReady ? '仍未确认原备注。重试会使用原内容，保留当前草稿。' : '上一次备注回执未知，核对后可提交新草稿。'}</span>
            ` : html`<button class="btn" title=${gateTitle} @click=${this._addNote}
              ?disabled=${this.actionLoading || readOnly || !this.noteText.trim()}>添加备注</button>`}
          </div>

          ${this.showPostmortemForm ? html`
            <div class="postmortem-section">
              <textarea
                class="note-input"
                aria-label="事件复盘"
                ?readonly=${readOnly}
                placeholder="输入复盘内容（支持 Markdown）..."
                style="min-height: 120px;"
                .value=${this.postmortemText}
                @input=${(e: Event) => { this.postmortemText = (e.target as HTMLTextAreaElement).value; }}
              ></textarea>
              <div style="margin-top: var(--space-sm); display: flex; gap: var(--space-sm);">
                <button class="btn btn-primary" title=${gateTitle} @click=${this._addPostmortem} ?disabled=${this.actionLoading || readOnly || !this.postmortemText.trim()}>提交复盘</button>
                <button class="btn" @click=${() => { this.showPostmortemForm = false; this.postmortemText = ""; }}>取消</button>
              </div>
            </div>
          ` : nothing}
        `;
        })() : nothing}
      </div>
    `;
  }
}

if (!customElements.get("event-management-page")) {
  customElements.define("event-management-page", EventManagementPage);
}
