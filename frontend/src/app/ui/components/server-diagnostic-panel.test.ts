import { afterEach, describe, expect, it } from 'vitest';
import { cleanupMounted, mountLit, settle } from '../../../testing/test-harness.ts';
import type { ServerDiagnosticEvidence } from './server-diagnostic-panel.js';
import './server-diagnostic-panel.js';

const evidence: ServerDiagnosticEvidence = {
  serverId: 7, collectedAt: '2026-08-26T08:00:00.000Z', expiresAt: '2026-08-26T08:05:00.000Z', quality: 'partial', truncated: true,
  sections: {
    network: { source: ['/proc/net/dev'], collectedAt: '2026-08-26T08:00:00.000Z', quality: 'good', truncated: false, items: [{ interface: 'eth0', rxErrors: 2, txErrors: 0 }] },
    processes: { source: ['/proc'], collectedAt: '2026-08-26T08:00:00.000Z', quality: 'partial', truncated: true, items: [{ pid: 12, command: 'sshd', cpuPercent: 1.2 }] },
    services: { source: ['systemctl'], collectedAt: '2026-08-26T08:00:00.000Z', quality: 'unknown', truncated: false, items: [], reason: 'SERVICE_QUERY_UNAVAILABLE' },
    logs: { source: ['journalctl'], collectedAt: '2026-08-26T08:00:00.000Z', quality: 'good', truncated: false, items: [{ timestamp: '2026-08-26T07:59:00.000Z', severity: 'warning', message: 'disk pressure' }] },
  },
  gaps: [{ section: 'services', code: 'SERVICE_QUERY_UNAVAILABLE', reason: 'systemctl unavailable' }],
};

async function mount(ev?: unknown) {
  const { el } = await mountLit<any>('server-diagnostic-panel');
  if (ev !== undefined) { el.evidence = ev; await settle(el); }
  return el;
}

describe('server-diagnostic-panel', () => {
  afterEach(() => cleanupMounted());

  it('renders evidence quality, source, freshness, truncation and gap reasons', async () => {
    const el = await mount(evidence);
    const text = el.shadowRoot?.textContent ?? el.textContent ?? '';
    for (const s of ['partial', '/proc/net/dev', '2026-08-26', 'truncated', 'SERVICE_QUERY_UNAVAILABLE', 'systemctl unavailable']) expect(text).toContain(s);
  });

  it('keeps untrusted log/config text as text nodes and renders empty state when absent', async () => {
    const payload = structuredClone(evidence);
    payload.sections.logs.items[0].message = '<img src=x onerror="alert(1)">';
    const el = await mount(payload);
    expect(el.shadowRoot?.querySelector('img')).toBeNull();
    expect(el.shadowRoot?.textContent).toContain('<img src=x onerror="alert(1)">');

    const empty = await mount();
    expect(empty.shadowRoot?.textContent).toContain('尚无诊断证据');
  });

  it('renders each API section once, explains empty logs in Chinese, and hides raw fields in details', async () => {
    const sec = (items: any[], reason?: string) => ({ items, reason, source: ['SSH'], collectedAt: '2026-10-21T00:00:00Z', quality: 'partial' });
    const services = sec([{ name: 'sshd.service', activeState: 'active', loadState: 'loaded', subState: 'running', description: 'SSH server' }]);
    const logs = sec([], 'SYSTEM_LOGS_EMPTY');
    const el = await mount({
      sections: { services, topProcesses: sec([{ pid: 1, cpuPercent: 0 }]), systemLogs: logs, listeningPorts: sec([{ port: 22 }]), interfaceErrors: sec([{ rxErrors: 0 }]) },
      serviceStatus: services, recentSystemLogs: logs, gaps: [{ section: 'systemLogs', reason: 'SYSTEM_LOGS_EMPTY' }],
    });
    expect(el.shadowRoot.querySelectorAll('.evidence-section')).toHaveLength(5);
    expect(el.shadowRoot.textContent).toContain('最近五分钟未取得警告及以上系统日志');
    expect(el.shadowRoot.textContent).toContain('没有日志不代表服务器正常');
    expect(el.shadowRoot.querySelector('details pre')?.textContent).toBeTruthy();
    el.sectionFilter = 'logs'; await settle(el);
    expect([el.shadowRoot.querySelectorAll('.evidence-section').length, el.shadowRoot.querySelectorAll('.gap').length]).toEqual([1, 1]);
  });
});
