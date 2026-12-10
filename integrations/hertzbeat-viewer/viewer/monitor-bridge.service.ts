import { Injectable, NgZone, OnDestroy } from '@angular/core';
import { BehaviorSubject, Observable, ReplaySubject, Subject, switchMap, take, throwError, timeout } from 'rxjs';

import {
  isRecord, parseGroups, parseMetrics, parseMonitor, protocolVersion, ranges,
  type HistoryData, type HistoryRange, type LatestData, type LatestGroupData, type MetricQuery, type MetricResult, type ViewerGroup, type ViewerMetric, type ViewerMonitor,
} from './hertzbeat-viewer-protocol';

const readTimeout = 15_000;
const activeLimit = 3;
const queueLimit = 256;
type MetricData = LatestData | LatestGroupData | HistoryData;

interface ViewerProfile {
  metrics: ViewerMetric[];
  groups: ViewerGroup[];
  monitor?: ViewerMonitor;
}

export interface ViewerPresentation {
  view: 'live' | 'history';
  metricId?: string;
  range?: HistoryRange;
  dimension?: string | null;
}

interface PendingRead {
  id: string;
  request: MetricQuery;
  respond(data: MetricResult<MetricData>): void;
  fail(error: Error): void;
}

function getParentOrigin(): string | undefined {
  const values = new URLSearchParams(window.location.search).getAll('parentOrigin');
  if (values.length !== 1 || window.parent === window) return undefined;
  try {
    const url = new URL(values[0]);
    return url.protocol === 'https:' && url.origin === values[0] ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

@Injectable({ providedIn: 'root' })
export class MonitorBridge implements OnDestroy {
  private readonly parentOrigin = getParentOrigin();
  private readonly profile = new ReplaySubject<ViewerProfile>(1);
  private readonly refresh = new Subject<void>();
  private readonly notices = new BehaviorSubject('');
  private readonly presentationChanges = new ReplaySubject<ViewerPresentation>(1);
  readonly refreshRequested = this.refresh.asObservable();
  readonly catalogNotice = this.notices.asObservable();
  readonly presentation = this.presentationChanges.asObservable();
  readonly currentProfile = this.profile.pipe(
    timeout({ first: readTimeout, with: () => throwError(() => new Error('无法连接 Slide，请重新打开指标页。')) })
  );
  private readonly queued: PendingRead[] = [];
  private readonly active = new Map<string, { read: PendingRead; deadline: number }>();
  private port?: MessagePort;
  private profileReceived = false;
  private nextId = 0;

  constructor(private readonly zone: NgZone) {
    if (this.parentOrigin) {
      window.addEventListener('message', this.receiveConnection);
      window.parent.postMessage({ type: 'slide-hertzbeat-viewer:ready', version: protocolVersion }, this.parentOrigin);
    } else {
      this.profile.error(new Error('请从受信任的 Slide 页面打开监控视图。'));
    }
  }

  private readonly receiveConnection = (event: MessageEvent): void => {
    const data: unknown = event.data;
    if (event.source !== window.parent || event.origin !== this.parentOrigin || event.ports.length !== 1
      || !isRecord(data) || data.type !== 'slide-hertzbeat-viewer:connect' || data.version !== protocolVersion
      || Object.keys(data).length !== 2) return;
    window.removeEventListener('message', this.receiveConnection);
    this.port = event.ports[0];
    this.port.addEventListener('message', this.receiveControl);
    this.port.start();
  };

  private readonly receiveControl = (event: MessageEvent): void => {
    const data: unknown = event.data;
    if (!isRecord(data) || event.ports.length !== 0) return;
    if (typeof data.id === 'string') {
      this.receiveResult(data.id, data);
      return;
    }
    if (data.version !== protocolVersion) return;
    if (data.type === 'slide-hertzbeat-viewer:profile' && Object.keys(data).every(key => ['type', 'version', 'metrics', 'groups', 'monitor'].includes(key))) {
      this.zone.run(() => {
        const metrics = parseMetrics(data.metrics);
        const groups = data.groups === undefined ? [] : parseGroups(data.groups, metrics);
        const monitor = data.monitor === undefined ? undefined : parseMonitor(data.monitor);
        if (metrics && groups && (data.monitor === undefined || monitor)) {
          this.profileReceived = true;
          this.profile.next({ metrics, groups, monitor });
        } else if (!this.profileReceived) {
          this.profile.error(new Error('Slide 返回的指标配置无效。'));
        }
      });
    }
    if (data.type === 'slide-hertzbeat-viewer:refresh' && Object.keys(data).length === 2) {
      this.zone.run(() => this.refresh.next());
    }
    if (data.type === 'slide-hertzbeat-viewer:catalog-notice' && Object.keys(data).length === 3 &&
      typeof data.message === 'string' && data.message.length <= 128) {
      const message = data.message;
      this.zone.run(() => this.notices.next(message));
    }
    if (data.type === 'slide-hertzbeat-viewer:presentation' && this.profileReceived) {
      const { view, metricId, range, dimension } = data;
      if ((view !== 'live' && view !== 'history') || (metricId !== undefined && typeof metricId !== 'string')
        || (range !== undefined && !ranges.includes(range as HistoryRange))
        || (dimension !== undefined && dimension !== null && typeof dimension !== 'string')) return;
      this.zone.run(() => this.presentationChanges.next({ view, metricId, range: range as HistoryRange | undefined, dimension }));
    }
  };

  select(metricId: string | undefined, range: HistoryRange, dimension?: string | null): void {
    this.port?.postMessage({ type: 'slide-hertzbeat-viewer:selection', version: protocolVersion, metricId, range, dimension });
  }

  openHistory(metricId: string, range: HistoryRange, dimension: string | null): void {
    this.port?.postMessage({ type: 'slide-hertzbeat-viewer:open-history', version: protocolVersion, metricId, range, dimension });
  }

  requestRefresh(): void {
    this.port?.postMessage({ type: 'slide-hertzbeat-viewer:request-refresh', version: protocolVersion });
  }

  reportHeight(height: number, view: ViewerPresentation['view']): void {
    this.port?.postMessage({ type: 'slide-hertzbeat-viewer:resize', version: protocolVersion, height, view });
  }

  latest(metricId: string): Observable<MetricResult<LatestData>> {
    return this.read({ operation: 'latest', metricId });
  }

  latestGroup(metricId: string): Observable<MetricResult<LatestGroupData>> {
    return this.read({ operation: 'latest-group', metricId });
  }

  history(metricId: string, range: HistoryRange): Observable<MetricResult<HistoryData>> {
    return this.read({ operation: 'history', metricId, range });
  }

  ngOnDestroy(): void {
    window.removeEventListener('message', this.receiveConnection);
    this.port?.removeEventListener('message', this.receiveControl);
    this.port?.close();
    this.port = undefined;
    for (const pending of this.active.values()) window.clearTimeout(pending.deadline);
    this.active.clear();
    this.queued.length = 0;
    this.profile.complete();
    this.refresh.complete();
    this.notices.complete();
    this.presentationChanges.complete();
  }

  private receiveResult(id: string, data: Record<string, unknown>): void {
    const entry = this.takeActive(id);
    if (!entry) return;
    const result = data.result;
    this.zone.run(() => {
      if (data.ok === true && isRecord(result) && result.code === 0 && isRecord(result.data)
        && result.data.metricId === entry.request.metricId && result.data.operation === entry.request.operation) {
        entry.respond(result as unknown as MetricResult<MetricData>);
      } else {
        entry.fail(new Error(data.ok === false && typeof data.error === 'string'
          ? data.error : 'Slide 返回的监控数据格式无效。'));
      }
    });
    this.drain();
  }

  private takeActive(id: string): PendingRead | undefined {
    const entry = this.active.get(id);
    if (!entry) return;
    this.active.delete(id);
    window.clearTimeout(entry.deadline);
    return entry.read;
  }

  private drain(): void {
    while (this.port && this.active.size < activeLimit) {
      const read = this.queued.shift();
      if (!read) return;
      const deadline = window.setTimeout(() => {
        if (!this.takeActive(read.id)) return;
        this.zone.run(() => read.fail(new Error('读取监控数据超时，请重试。')));
        this.drain();
      }, readTimeout);
      this.active.set(read.id, { read, deadline });
      try {
        this.port.postMessage({ id: read.id, ...read.request });
      } catch {
        this.takeActive(read.id);
        this.zone.run(() => read.fail(new Error('无法读取 Slide 的监控数据。')));
      }
    }
  }

  private read<T extends MetricData>(request: MetricQuery): Observable<MetricResult<T>> {
    return this.currentProfile.pipe(
      take(1),
      switchMap(() => new Observable<MetricResult<T>>(subscriber => {
        if (this.queued.length >= queueLimit) {
          subscriber.error(new Error('待查询的指标过多，请稍后重试。'));
          return;
        }
        const read: PendingRead = {
          id: String(++this.nextId),
          request,
          respond: data => {
            subscriber.next(data as MetricResult<T>);
            subscriber.complete();
          },
          fail: error => subscriber.error(error),
        };
        this.queued.push(read);
        this.drain();
        return () => {
          // Unsent work can be dropped, but on-wire reads retain their slot until the parent responds.
          const index = this.queued.indexOf(read);
          if (index >= 0) this.queued.splice(index, 1);
        };
      }))
    );
  }
}
