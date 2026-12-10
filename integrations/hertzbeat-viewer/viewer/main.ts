import { registerLocaleData } from '@angular/common';
import zh from '@angular/common/locales/zh';
import { FieldTimeOutline, FrownOutline, FullscreenOutline, MehOutline, SmileOutline, SyncOutline } from '@ant-design/icons-angular/icons';
import { Component, DestroyRef, ElementRef, LOCALE_ID, NgModule, NgZone, QueryList, ViewChild, ViewChildren } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { BrowserModule } from '@angular/platform-browser';
import { NoopAnimationsModule } from '@angular/platform-browser/animations';
import { platformBrowserDynamic } from '@angular/platform-browser-dynamic';
import { LineChart } from 'echarts/charts';
import { DataZoomComponent, GridComponent, LegendComponent, TitleComponent, ToolboxComponent, TooltipComponent } from 'echarts/components';
import * as echarts from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';
import { NgxEchartsModule } from 'ngx-echarts';
import { NzButtonModule } from 'ng-zorro-antd/button';
import { NzCardModule } from 'ng-zorro-antd/card';
import { NzDescriptionsModule } from 'ng-zorro-antd/descriptions';
import { NzIconModule } from 'ng-zorro-antd/icon';
import { NZ_I18N, zh_CN } from 'ng-zorro-antd/i18n';
import { NzModalModule } from 'ng-zorro-antd/modal';
import { NzSpinModule } from 'ng-zorro-antd/spin';
import { NzTableModule } from 'ng-zorro-antd/table';
import { NzTagModule } from 'ng-zorro-antd/tag';
import { NzToolTipModule } from 'ng-zorro-antd/tooltip';

import { MonitorDataChartComponent } from '../app/routes/monitor/monitor-data-chart/monitor-data-chart.component';
import { MonitorDataTableComponent } from '../app/routes/monitor/monitor-data-table/monitor-data-table.component';
import { ViewerLabelPipe } from './labels';
import { maxViewerContentHeight, type HistoryRange, type ViewerGroup, type ViewerMetric, type ViewerMonitor } from './hertzbeat-viewer-protocol';
import { MonitorBridge, type ViewerPresentation } from './monitor-bridge.service';

registerLocaleData(zh);
echarts.use([LineChart, DataZoomComponent, GridComponent, LegendComponent, TitleComponent, ToolboxComponent, TooltipComponent, CanvasRenderer]);

interface Panel {
  id: string;
  label: string;
  visible: boolean;
  loaded: boolean;
  revision: number;
}

interface LivePanel extends Panel {
  group?: ViewerGroup;
  metric?: ViewerMetric;
}

interface HistoryPanel extends Panel {
  metric: ViewerMetric;
  range: HistoryRange;
  groupLabel?: string;
}

function panelState(id: string, label: string): Panel {
  return { id, label, visible: false, loaded: false, revision: 0 };
}

@Component({
  selector: 'slide-hertzbeat-viewer',
  templateUrl: './viewer.html',
})
class ViewerComponent {
  @ViewChild('viewerContent', { static: true }) private content!: ElementRef<HTMLElement>;
  @ViewChildren('sourcePanel', { read: ElementRef }) private panelElements!: QueryList<ElementRef<HTMLElement>>;
  private contentObserver?: ResizeObserver;
  private panelObserver?: IntersectionObserver;
  private observedPanels = new Map<HTMLElement, LivePanel | HistoryPanel>();
  private revision = 0;
  private catalogSignature = '';
  private historyPanels: HistoryPanel[] = [];
  private metricsById = new Map<string, ViewerMetric>();
  private refreshAt = 0;

  monitorTask?: ViewerMonitor;
  readonly taskStatus = {
    up: { label: '正常', icon: 'smile' },
    down: { label: '宕机', icon: 'frown' },
    paused: { label: '暂停', icon: 'meh' },
    unknown: { label: '未知', icon: undefined },
  };
  readonly refreshOptions = [10, 30, 60, 90, 300, 0];
  refreshInterval = 90;
  refreshIn = this.refreshInterval;

  view: 'live' | 'history' = 'live';
  range: HistoryRange = '30m';
  rowDimension?: string | null;
  livePanels: LivePanel[] = [];
  shownHistoryPanels: HistoryPanel[] = [];
  focusedPanel?: HistoryPanel;
  presented = false;
  errorMessage = '';
  catalogNotice = '';

  readonly presets: { range: HistoryRange; label: string }[] = [
    { range: '30m', label: '最近 30 分钟' },
    { range: '1h', label: '最近 1 小时' },
    { range: '6h', label: '最近 6 小时' },
    { range: '1d', label: '最近 1 天' },
    { range: '1w', label: '最近 1 周' },
    { range: '4w', label: '最近 4 周' },
    { range: '12w', label: '最近 12 周' },
  ];

  constructor(private readonly monitor: MonitorBridge, private readonly zone: NgZone, private readonly destroyRef: DestroyRef) {
    monitor.refreshRequested.pipe(takeUntilDestroyed()).subscribe(() => this.refreshVisible());
    monitor.catalogNotice.pipe(takeUntilDestroyed()).subscribe(notice => { this.catalogNotice = notice; });
    monitor.currentProfile.pipe(takeUntilDestroyed()).subscribe({
      next: ({ metrics, groups, monitor }) => {
        this.monitorTask = monitor;
        this.applyProfile(metrics, groups);
      },
      error: (error: Error) => { this.errorMessage = error.message; }
    });
    monitor.presentation.pipe(takeUntilDestroyed()).subscribe(presentation => this.applyPresentation(presentation));
    this.setRefreshInterval(this.refreshInterval);
    const refreshTimer = this.zone.runOutsideAngular(() => window.setInterval(() => {
      if (!this.presented || !this.refreshInterval || document.visibilityState === 'hidden') return;
      this.zone.run(() => {
        this.refreshIn = Math.max(0, Math.ceil((this.refreshAt - Date.now()) / 1000));
        if (this.refreshIn === 0) this.requestRefresh();
      });
    }, 1000));
    this.destroyRef.onDestroy(() => window.clearInterval(refreshTimer));
  }

  private applyProfile(metrics: ViewerMetric[], groups: ViewerGroup[]): void {
    const signature = JSON.stringify({ metrics, groups });
    if (this.catalogSignature === signature) return;
    this.catalogSignature = signature;
    const priorLive = new Map(this.livePanels.map(panel => [panel.id, panel]));
    this.livePanels = groups.length
      ? groups.map(group => {
        const prior = priorLive.get(group.id);
        return prior && JSON.stringify(prior.group) === JSON.stringify(group)
          ? prior : { ...panelState(group.id, group.label), group };
      })
      : metrics.map(metric => {
        const prior = priorLive.get(metric.id);
        return prior && JSON.stringify(prior.metric) === JSON.stringify(metric)
          ? prior : { ...panelState(metric.id, metric.label), metric };
      });

    const priorHistory = new Map(this.historyPanels.map(panel => [panel.id, panel]));
    const createPanel = (metric: ViewerMetric, groupLabel?: string) => {
      const prior = priorHistory.get(metric.id);
      return prior && prior.groupLabel === groupLabel && JSON.stringify(prior.metric) === JSON.stringify(metric)
        ? prior
        : this.createHistoryPanel(metric, groupLabel);
    };
    const history = metrics.filter(metric => metric.history);
    this.metricsById = new Map(history.map(metric => [metric.id, metric]));
    const included = new Set<string>();
    this.historyPanels = groups.length
      ? groups.flatMap(group => group.columns.flatMap(column => {
        const metric = column.historyMetricId && this.metricsById.get(column.historyMetricId);
        if (!metric || included.has(metric.id)) return [];
        included.add(metric.id);
        return [createPanel(metric, group.label)];
      }))
      : history.map(metric => createPanel(metric));
    this.setFocusedMetric(this.focusedPanel?.metric.id);
    if (!this.focusedPanel) this.rowDimension = undefined;
  }

  private applyPresentation({ view, metricId, range, dimension }: ViewerPresentation): void {
    const changedView = this.view !== view;
    if (changedView) {
      for (const panel of this.currentPanels()) {
        panel.loaded = false;
        panel.visible = false;
      }
    }
    this.view = view;
    this.range = range ?? '30m';
    this.setFocusedMetric(view === 'history' ? metricId : undefined);
    this.rowDimension = this.focusedPanel ? dimension : undefined;
    this.updateVisiblePanels();
    this.presented = true;
    if (changedView) {
      this.zone.runOutsideAngular(() => window.requestAnimationFrame(() => {
        const element = this.content?.nativeElement;
        if (element?.isConnected) this.reportSize(element.getBoundingClientRect().height);
      }));
    }
  }

  private createHistoryPanel(metric: ViewerMetric, groupLabel?: string, id = metric.id): HistoryPanel {
    return { ...panelState(id, metric.label), metric, range: this.range, groupLabel };
  }

  private setFocusedMetric(metricId?: string): void {
    const metric = metricId ? this.metricsById.get(metricId) : undefined;
    const nativePanel = this.historyPanels.find(panel => panel.metric.id === metricId);
    if (this.focusedPanel?.metric !== metric || this.focusedPanel?.groupLabel !== nativePanel?.groupLabel) {
      this.focusedPanel = metric ? this.createHistoryPanel(metric, nativePanel?.groupLabel, `focus:${metric.id}`) : undefined;
      if (nativePanel) nativePanel.loaded = false;
    }
    this.shownHistoryPanels = nativePanel ? this.historyPanels.filter(panel => panel !== nativePanel) : this.historyPanels;
  }

  private currentPanels(): (LivePanel | HistoryPanel)[] {
    if (this.view === 'live') return this.livePanels;
    return this.focusedPanel ? [this.focusedPanel, ...this.shownHistoryPanels] : this.shownHistoryPanels;
  }

  ngAfterViewInit(): void {
    this.contentObserver = new ResizeObserver(([entry]) => this.reportSize(entry.borderBoxSize[0].blockSize));
    this.contentObserver.observe(this.content.nativeElement);
    // An implicit root accounts for clipping by the enclosing Slide page as well as the iframe.
    this.panelObserver = this.zone.runOutsideAngular(() => new IntersectionObserver(entries => this.zone.run(() => {
      for (const entry of entries) {
        const panel = this.observedPanels.get(entry.target as HTMLElement);
        if (panel) panel.visible = entry.isIntersecting;
      }
      this.updateVisiblePanels();
    })));
    this.panelElements.changes.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => this.observePanels());
    this.observePanels();
  }

  private reportSize(contentHeight: number): void {
    const padding = getComputedStyle(document.body);
    const height = Math.ceil(contentHeight + parseFloat(padding.paddingTop) + parseFloat(padding.paddingBottom));
    this.monitor.reportHeight(Math.min(height, maxViewerContentHeight), this.view);
  }

  private observePanels(): void {
    const panels = new Map(this.currentPanels().map(panel => [panel.id, panel]));
    const observed = new Map<HTMLElement, LivePanel | HistoryPanel>();
    for (const ref of this.panelElements) {
      const element = ref.nativeElement;
      const panel = panels.get(element.dataset['panel'] ?? '');
      if (!panel) continue;
      observed.set(element, panel);
      if (!this.observedPanels.has(element)) this.panelObserver?.observe(element);
    }
    for (const [element, panel] of this.observedPanels) {
      if (observed.has(element)) continue;
      this.panelObserver?.unobserve(element);
      panel.visible = false;
    }
    this.observedPanels = observed;
  }

  private updateVisiblePanels(): void {
    const firstViewportPanels = this.view === 'live' ? 4 : 3;
    for (const [index, panel] of this.currentPanels().entries()) {
      if (!panel.visible && (panel.loaded || index >= firstViewportPanels)) continue;
      panel.loaded = true;
      panel.revision = this.revision;
      if ('range' in panel) panel.range = this.range;
    }
  }

  ngOnDestroy(): void {
    this.contentObserver?.disconnect();
    this.panelObserver?.disconnect();
  }

  selectRange(range: HistoryRange): void {
    if (range === this.range) return;
    this.range = range;
    this.updateVisiblePanels();
    this.monitor.select(this.focusedPanel?.metric.id, range, this.rowDimension);
  }

  clearRowTrend(): void {
    this.rowDimension = undefined;
    this.monitor.select(this.focusedPanel?.metric.id, this.range);
  }

  clearFocus(): void {
    this.setFocusedMetric(undefined);
    this.clearRowTrend();
    this.content.nativeElement.querySelector<HTMLButtonElement>('.time-presets [aria-pressed="true"]')?.focus();
  }

  showHistory({ metricId, dimension }: { metricId: string; dimension: string | null }): void {
    this.monitor.openHistory(metricId, this.range, dimension);
  }

  setRefreshInterval(seconds: number): void {
    this.refreshInterval = seconds;
    this.refreshIn = seconds;
    this.refreshAt = Date.now() + seconds * 1000;
  }

  requestRefresh(): void {
    this.setRefreshInterval(this.refreshInterval);
    this.monitor.requestRefresh();
  }

  private refreshVisible(): void {
    if (document.visibilityState === 'hidden') return;
    this.revision++;
    this.updateVisiblePanels();
  }
}

@NgModule({
  declarations: [ViewerComponent, MonitorDataTableComponent, MonitorDataChartComponent, ViewerLabelPipe],
  imports: [
    BrowserModule,
    NoopAnimationsModule,
    NzButtonModule,
    NzCardModule,
    NzDescriptionsModule,
    NzIconModule.forRoot([FieldTimeOutline, FrownOutline, FullscreenOutline, MehOutline, SmileOutline, SyncOutline]),
    NzModalModule,
    NzSpinModule,
    NzTableModule,
    NzTagModule,
    NzToolTipModule,
    NgxEchartsModule.forRoot({ echarts }),
  ],
  providers: [
    { provide: LOCALE_ID, useValue: 'zh-CN' },
    { provide: NZ_I18N, useValue: zh_CN },
  ],
  bootstrap: [ViewerComponent],
})
class ViewerModule {}

platformBrowserDynamic().bootstrapModule(ViewerModule).catch(error => {
  console.error(error);
  const root = document.querySelector('slide-hertzbeat-viewer');
  if (root) root.textContent = '无法启动监控视图。';
});
