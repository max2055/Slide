import type { EChartsOption } from 'echarts';
import { Observable } from 'rxjs';

export interface HistoryValue {
  time: number;
  origin: number | null;
  mean?: number | null;
  min?: number | null;
  max?: number | null;
}

interface WorkerResult {
  data: EChartsOption;
  progress: number;
}

export function createWorker(values: Record<string, HistoryValue[]>, isInterval = false): Observable<EChartsOption> {
  return new Observable(subscriber => {
    const worker = new Worker(new URL('../app/routes/monitor/monitor-data-chart/monitor-data-chart.worker', import.meta.url), {
      type: 'module',
      name: 'hertzbeat-viewer-chart'
    });

    worker.onmessage = (event: MessageEvent<WorkerResult>) => {
      if (event.data.progress === 100) {
        subscriber.next(event.data.data);
        subscriber.complete();
      }
    };
    worker.onerror = () => subscriber.error(new Error('无法绘制历史趋势。'));
    worker.onmessageerror = () => subscriber.error(new Error('无法读取历史趋势。'));
    worker.postMessage({ values, isInterval });
    return () => worker.terminate();
  });
}
