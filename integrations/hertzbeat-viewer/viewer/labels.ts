import { Pipe, PipeTransform } from '@angular/core';

const labels: Readonly<Record<string, string>> = {
  'monitor.collect.time': '采集时间',
  'monitor.detail.value.null': '无数据',
  'monitor.detail.chart.no-data': '暂无数据',
  'monitor.detail.chart.data-loading': '正在读取历史数据',
  'monitor.detail.chart.data-processing': '正在绘制趋势',
};

export function translate(key: string): string {
  return labels[key] ?? key;
}
@Pipe({ name: 'i18n' })
export class ViewerLabelPipe implements PipeTransform {
  transform(key: string): string {
    return translate(key);
  }
}
