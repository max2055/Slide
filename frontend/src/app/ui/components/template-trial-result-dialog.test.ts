import { afterEach, expect, it, vi } from 'vitest';
import type { AppDataTable } from './app-data-table.js';
import type { AppDialog } from './app-dialog.js';
import type { TemplatePreview, TemplatePreviewItem, TemplateTrial, TemplateTrialSample } from './metric-api.js';
import { TemplateTrialResultDialog, nativeTrialPassed, trialResultItemKey } from './template-trial-result-dialog.js';

afterEach(() => document.body.replaceChildren());

const item = (id: string, version = '1.0.0'): TemplatePreviewItem => {
  const release = { id: 'shared', version, digest: `sha256:${version[0].repeat(64)}` };
  return {
    template_id: 'linux', item_id: id, item_version: 2, canonical_metric: { id, semantic_version: '1.0.0' },
    unit: 'By', dimensions: {}, release, release_ref: `${release.id}@${release.version}#${release.digest}`,
    collector_id: 'shared-collector', implementation_id: 'builtin:linux.shared', enabled: true,
    decision: 'collect', capability: 'supported',
  };
};
const attemptId = (item: TemplatePreviewItem) => `template-trial:server:8:0:${item.release_ref}:${item.collector_id}`;
const observedAt = '2026-12-06T06:21:10.000Z';
const sample = (item: TemplatePreviewItem, mount: string, value: unknown): TemplateTrialSample => ({
  template_id: item.template_id, item_id: item.item_id, item_version: item.item_version,
  metric: item.canonical_metric, value, unit: 'By', dimensions: { mount }, observed_at: observedAt,
  quality: value == null ? { status: 'unknown', reason: 'source_error' } : { status: 'good' },
  read: { collector_id: item.collector_id, attempt_ids: [attemptId(item)], status: value == null ? 'no_value' : 'succeeded' },
  transform: { version: '1.0.0' }, unit_check: { input_unit: 'By', output_unit: 'By' },
});
const evidence = (item: TemplatePreviewItem, passed: boolean): TemplateTrial['items'][number] => ({
  template_id: item.template_id, item_id: item.item_id, item_version: item.item_version,
  phases: { read: passed, transform: passed, unit: passed },
});
const preview = (items: TemplatePreviewItem[]): TemplatePreview => ({
  template: true, resource: { type: 'server', id: 8 }, revision: 0, resolution_identity: 'selection',
  executable: true, settings: {}, parameters: [], releases: [], items, excluded: [],
  budget: { estimated_series_upper_bound: 4, max_series_per_resource: 100, requests_per_hour_estimate: 1 }, plan: {},
});
const trial = (overrides: Partial<TemplateTrial>): TemplateTrial => ({
  trial: true, persisted: false, decision: 'attempted', resolution_identity: 'selection', receipt_id: '',
  expires_at: observedAt, items: [], optional_exclusions: [], samples: [], attempts: [], releases: [], ...overrides,
});

async function mount(trial: TemplateTrial | null, preview: TemplatePreview | null, itemNames: Record<string, string> = {}) {
  const element = new TemplateTrialResultDialog();
  element.trial = trial;
  element.preview = preview;
  element.templateNames = { linux: 'Linux 系统资源' };
  element.itemNames = itemNames;
  element.resourceName = '示例主机';
  element.open = true;
  document.body.append(element);
  await element.updateComplete;
  await element.renderRoot.querySelector<AppDialog>('app-dialog')?.updateComplete;
  await element.renderRoot.querySelector<AppDataTable>('app-data-table')?.updateComplete;
  return element;
}

it('preserves trial samples and matches a failed collector only to the exact monitored item and release', async () => {
  const disk = item('linux.filesystem.discovered_used_bytes');
  const memory = item('linux.memory.used_bytes', '2.0.0');
  const uptime = item('linux.uptime.seconds', '3.0.0');
  const optional = item('linux.swap.used_percent');
  const response = trial({
    items: [evidence(disk, true), evidence(memory, false), evidence(uptime, false)],
    optional_exclusions: [evidence(optional, false)],
    samples: [sample(disk, '/data', { encoding: 'uint64', value: '9007199254740993' }), sample(disk, '/root', null)],
    attempts: [
      { id: attemptId(disk), collector_id: disk.collector_id, status: 'partial', error: 'parse_error' },
      { id: attemptId(memory), collector_id: memory.collector_id, status: 'failed', error: 'timeout' },
      { collector_id: uptime.collector_id, status: 'failed', error: 'permission_denied' },
    ],
  });
  const dialog = await mount(response, preview([disk, memory, uptime, optional]), {
    [trialResultItemKey(disk)]: '磁盘空间',
    [trialResultItemKey(memory)]: '内存空间',
    [trialResultItemKey(uptime)]: '系统运行时长',
  });
  const rows = [...dialog.renderRoot.querySelectorAll<HTMLTableRowElement>('tbody tr')];
  const values = rows.map(row => [...row.cells].map(cell => cell.textContent?.trim()));
  const badges = rows.map(row => [...row.querySelector('app-badge')!.childNodes]
    .filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent?.trim()).join(''));
  expect(badges).toEqual(['通过', '样本无效', '失败', '失败', '可选项排除']);
  expect(values[0][0]).toContain('磁盘空间');
  expect(values[0][0]).toContain('mount=/data');
  expect(values[0].slice(2, 4)).toEqual(['9,007,199,254,740,993', '字节']);
  expect(rows[0].querySelector('time')?.dateTime).toBe(observedAt);
  expect(values[1][0]).toContain('mount=/root');
  expect(values[1][5]).toContain('数据源错误');
  expect(values[2].slice(2)).toEqual(['—', '—', '—', '采集器读取超时']);
  expect(values[3].slice(2)).toEqual(['—', '—', '—', '未返回样本']);
  expect(dialog.renderRoot.querySelector('.trial-counts')?.textContent).toContain('1 项通过 · 2 项失败 · 1 项排除');
  const sharedErrors = dialog.renderRoot.querySelector('[aria-label="本次试采的采集器错误"]');
  expect(sharedErrors?.textContent).toContain('采集器解析失败');
  expect(sharedErrors?.textContent).toContain('采集器权限不足');
  expect(sharedErrors?.textContent).not.toContain('采集器读取超时');
  expect(nativeTrialPassed(response)).toBe(false);
});

it('uses trial-owned zero values and emits the same close event from Escape and the footer', async () => {
  const monitor = item('linux.filesystem.discovered_used_bytes');
  const response = trial({
    receipt_id: 'configured-receipt',
    items: [evidence(monitor, true)],
    samples: [sample(monitor, '/data', { encoding: 'float64', value: 0 })],
  });
  const element = await mount(response, null);
  const overlay = element.renderRoot.querySelector<AppDialog>('app-dialog')!;
  const onClose = vi.fn();
  element.addEventListener('trial-result-close', onClose);
  expect(nativeTrialPassed(response)).toBe(true);
  expect(element.renderRoot.querySelector('.trial-value')?.textContent).toBe('0');
  expect(element.renderRoot.querySelector('.trial-counts')?.textContent).toContain('试采通过');
  element.renderRoot.querySelector<HTMLButtonElement>('button[slot=footer]')?.click();
  overlay.renderRoot.querySelector('dialog')?.dispatchEvent(new Event('cancel', { cancelable: true }));
  expect(onClose).toHaveBeenCalledTimes(2);
});
