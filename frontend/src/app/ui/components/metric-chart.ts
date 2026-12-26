import { LitElement, css, html } from "lit";
import { customElement, property } from "lit/decorators.js";
import * as echarts from "echarts";
import type { EChartsOption, EChartsType } from "echarts";
import { formatMetricTime, isMetricTimestamp } from "./metric-time.js";

export interface MetricSeries {
  name: string;
  data: Array<number | null>;
  color?: string;
  showSymbols?: boolean;
  showIsolatedPoints?: boolean;
  pointsOnly?: boolean;
  min?: Array<number | null>;
  max?: Array<number | null>;
}

export interface ThresholdConfig { name: string; value: number; color: string; }

const isolatedSymbols = (data: MetricSeries["data"], size: number) => ({
  showSymbol: true, showAllSymbol: true, symbolSize: size,
  symbol: (_value: unknown, { dataIndex }: { dataIndex: number }) =>
    data[dataIndex - 1] == null && data[dataIndex + 1] == null ? "circle" : "none",
});

@customElement("metric-chart")
export class MetricChart extends LitElement {
  static override styles = css`
    :host { display: block; background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-lg); overflow: hidden; }
    .chart-header { display: flex; justify-content: space-between; align-items: center; padding: 12px 16px; border-bottom: 1px solid var(--border); background: var(--bg-elevated); }
    .chart-title { font-size: 14px; font-weight: 600; color: var(--text-strong); }
    .chart-container { width: 100%; }
    .chart-empty { display: flex; align-items: center; justify-content: center; min-height: 200px; color: var(--muted); font-size: 13px; }
    .chart-timezone { margin: 0; padding: var(--space-sm) var(--space-md); color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
    :host([compact]) .chart-header { padding: 8px 12px; }
    :host([compact]) .chart-title { font-size: 12px; font-weight: 600; }
    :host([compact]) .chart-container { padding: 4px 8px 8px; }
  `;

  @property({ type: Array }) timeData: string[] = [];
  @property({ type: Array }) series: MetricSeries[] = [];
  @property({ attribute: false }) regions: Array<{ name: string; from: number; to: number; color: string }> = [];
  @property({ type: Array }) thresholds: ThresholdConfig[] = [];
  @property({ type: String }) title = "";
  @property({ type: String }) height = "280px";
  @property({ type: String }) yAxisLabel = "";
  @property({ attribute: false }) formatValue?: (value: number) => string;
  @property({ type: Number }) yAxisMax = 100;
  @property({ type: Boolean }) percentage = false;
  @property({ type: Boolean }) compact = false;

  private _chartContainer: HTMLDivElement | null = null;
  private _chart: EChartsType | null = null;
  private _resizeObserver: ResizeObserver | null = null;
  private _rafId: number | null = null;
  private _themeObserver: MutationObserver | null = null;

  override connectedCallback() {
    super.connectedCallback();
    this._themeObserver = new MutationObserver(() => this._updateChart());
    this._themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
    if (this._chartContainer && !this._chart && this.timeData.length > 0 && this.series.length > 0) this._initChart();
    if (this._chart) requestAnimationFrame(() => this._chart?.resize());
  }

  override firstUpdated() {
    this._chartContainer = this.shadowRoot?.querySelector(".chart-container") as HTMLDivElement;
    if (this._chartContainer) { this._applyHeight(); this._initChart(); }
  }

  override updated(changedProperties: Map<string, unknown>) {
    if (["timeData", "series", "thresholds", "regions", "formatValue", "yAxisLabel"].some((k) => changedProperties.has(k)) && this._chart) {
      this._updateChart();
      this._chart.resize();
    }
    if (changedProperties.has("height")) { this._applyHeight(); this._chart?.resize(); }
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this._themeObserver?.disconnect();
    this._themeObserver = null;
    if (this._rafId) { cancelAnimationFrame(this._rafId); this._rafId = null; }
    this._resizeObserver?.disconnect();
    this._resizeObserver = null;
    this._chart?.dispose();
    this._chart = null;
  }

  private _initChart() {
    if (!this._chartContainer) return;
    this._chart = echarts.init(this._chartContainer, undefined, { renderer: "canvas" });
    this._resizeObserver = new ResizeObserver(() => this._chart?.resize());
    this._resizeObserver.observe(this._chartContainer);
    this._updateChart();
    requestAnimationFrame(() => this._chart?.resize());
  }

  private _resolveColor(value: string): number[] | undefined {
    const probe = document.createElement("span");
    probe.style.color = value;
    if (!probe.style.color) return undefined;
    probe.hidden = true;
    this.shadowRoot!.append(probe);
    const resolved = getComputedStyle(probe).color;
    probe.remove();
    const rgba = echarts.color.parse(resolved);
    if (rgba) return rgba;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d");
    if (!context) return undefined;
    context.fillStyle = resolved;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  }

  private _updateChart() {
    if (!this._chart) return;
    if (this._rafId) cancelAnimationFrame(this._rafId);
    this._rafId = requestAnimationFrame(() => {
      if (!this._chart) return;
      if (!this.timeData.length || !this.series.length) { this._chart.clear(); return; }
      const style = getComputedStyle(this);
      const text = style.getPropertyValue("--text").trim();
      const muted = style.getPropertyValue("--muted").trim();
      const border = style.getPropertyValue("--border").trim();

      const seriesOptions: Record<string, unknown>[] = [];
      this.series.forEach((s, index) => {
        const rgba = s.color ? this._resolveColor(s.color) : undefined;
        const color = (opacity: number) => (rgba ? `rgba(${rgba[0]},${rgba[1]},${rgba[2]},${rgba[3] * opacity})` : undefined);
        const base: Record<string, unknown> = {
          name: s.name, type: "line" as const, data: s.data, smooth: true,
          showSymbol: s.showSymbols ?? false, symbolSize: s.showSymbols ? 5 : undefined,
          ...(s.showIsolatedPoints ? (s.showSymbols ? { showAllSymbol: true } : isolatedSymbols(s.data, 5)) : {}),
          lineStyle: { width: s.pointsOnly ? 0 : 2 },
          itemStyle: rgba ? { color: color(1) } : undefined,
          areaStyle: rgba ? { color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: color(64 / 255)! }, { offset: 1, color: color(5 / 255)! }]) } : undefined,
        };
        if (index === 0 && this.regions.length) {
          base.markArea = {
            silent: true,
            data: this.regions.map((r) => {
              const c = this._resolveColor(r.color);
              return [{ name: r.name, xAxis: r.from, itemStyle: { color: c ? `rgba(${c[0]},${c[1]},${c[2]},0.12)` : undefined } }, { xAxis: r.to }];
            }),
          };
        }
        if (index === 0 && this.thresholds?.length) {
          base.markLine = {
            silent: true,
            data: this.thresholds.map((t) => {
              const c = this._resolveColor(t.color);
              const lineColor = c ? `rgba(${c.join(",")})` : undefined;
              return { yAxis: t.value, name: t.name, lineStyle: { color: lineColor, type: "dashed" as const, width: 1 }, label: { formatter: `{name}: ${t.value}`, position: "end" as const, color: lineColor } };
            }),
          };
        }
        seriesOptions.push(base);
        const boundSymbols = (vals: MetricSeries["data"]) => s.pointsOnly
          ? { showSymbol: true, showAllSymbol: true, symbolSize: 3 }
          : s.showIsolatedPoints ? isolatedSymbols(vals, 3) : { showSymbol: false };
        const boundLine = { width: s.pointsOnly ? 0 : 1, type: "dashed" as const, opacity: 0.7 };
        for (const [label, vals] of [["下限", s.min], ["上限", s.max]] as const) {
          if (vals) seriesOptions.push({ name: `${s.name} · ${label}`, type: "line" as const, data: vals, smooth: true, ...boundSymbols(vals), lineStyle: boundLine, itemStyle: rgba ? { color: color(0.7) } : undefined, z: 1 });
        }
      });

      const option: EChartsOption = {
        tooltip: {
          trigger: "axis",
          ...(this.formatValue ? { valueFormatter: (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? this.formatValue!(v) : "—") } : {}),
          backgroundColor: style.getPropertyValue("--popover").trim(), borderColor: border,
          textStyle: { color: text, fontSize: 12 }, axisPointer: { type: "line", lineStyle: { color: muted, type: "dashed" } },
        },
        legend: { data: seriesOptions.map((s) => s.name as string), top: 0, right: 10, textStyle: { color: text, fontSize: 12 }, itemWidth: 12, itemHeight: 8 },
        grid: { left: 50, right: 20, top: seriesOptions.length > 1 ? 36 : 10, bottom: 30 },
        xAxis: {
          type: "category", data: this.timeData, boundaryGap: false, axisLine: { lineStyle: { color: border } }, splitLine: { show: false },
          axisLabel: {
            color: muted, fontSize: 11, interval: "auto", rotate: 0, hideOverlap: true,
            formatter: (val: string) => {
              const first = this.timeData[0], last = this.timeData.at(-1)!;
              const spansDays = isMetricTimestamp(first) && isMetricTimestamp(last) && new Date(first).toLocaleDateString() !== new Date(last).toLocaleDateString();
              return formatMetricTime(val, spansDays);
            },
          },
        },
        yAxis: {
          type: "value", name: this.yAxisLabel || undefined, nameTextStyle: { color: muted },
          min: this.percentage ? 0 : undefined, max: this.percentage ? this.yAxisMax : undefined,
          axisLabel: { color: muted, fontSize: 11, formatter: this.percentage ? "{value}%" : "{value}" },
          splitLine: { lineStyle: { color: border, type: "dashed" } }, axisLine: { show: false },
        },
        series: seriesOptions,
      };
      this._chart.setOption(option, true);
    });
  }

  private _applyHeight() { if (this._chartContainer) this._chartContainer.style.height = this.height; }

  override render() {
    return html`
      <div class="chart-header"><span class="chart-title">${this.title}</span></div>
      ${this.timeData.some(isMetricTimestamp) ? html`<p class="chart-timezone">本地时间（${Intl.DateTimeFormat().resolvedOptions().timeZone}）；悬停查看完整原始时间及其时区。</p>` : ""}
      <div class="chart-container" style="height: ${this.height}"></div>
    `;
  }
}
