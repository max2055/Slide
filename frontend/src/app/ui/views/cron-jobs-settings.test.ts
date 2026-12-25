import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../../../testing/test-harness.ts';

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast }));

import './cron-jobs-settings.js';

type Page = HTMLElement & Record<string, any>;
const job = { id: 42, name: '准确指标采集', cron_expr: '* * * * *', enabled: true, last_result: 'success' };
const res = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });

async function mount(): Promise<Page> {
  const page = document.createElement('cron-jobs-settings') as Page;
  document.body.append(page);
  await vi.waitFor(() => expect(page.loading).toBe(false));
  await page.updateComplete;
  return page;
}
async function submit(page: Page, id = 42) {
  page.openTriggerDialog({ ...job, id });
  await page.confirmTrigger();
  await page.updateComplete;
}

describe('Cron exact run tracking', () => {
  beforeEach(() => {
    vi.useFakeTimers(); localStorage.clear(); localStorage.setItem('permissions', JSON.stringify(['cron:view', 'cron:manage']));
    authFetch.mockReset(); showToast.mockReset();
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/cron/jobs') return res([job]);
      const jobId = Number(url.split('/')[4]);
      return url.endsWith('/run') ? res({ jobId, runId: `run-${jobId}`, status: 'queued' }, 202) : res({ jobId, runId: `run-${jobId}`, status: 'running' });
    });
  });
  afterEach(() => { document.body.replaceChildren(); vi.clearAllTimers(); vi.useRealTimers(); });

  it('tracks queued runs across dialog close, isolates multi-run abort on unmount, handles offline/retry/403/legacy logs, and ignores empty trigger', async () => {
    const p1 = await mount(); await submit(p1);
    expect(p1.shadowRoot!.textContent).toContain('排队中');
    await vi.advanceTimersByTimeAsync(3000);
    expect(authFetch).toHaveBeenCalledWith('/api/cron/jobs/42/runs/run-42', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(authFetch.mock.calls.every(([u]) => !u.includes('/logs') && !u.includes('null'))).toBe(true);

    // Unconfirmed offline + resume after refresh without duplicate POST
    authFetch.mockRejectedValueOnce(new Error('offline'));
    await vi.advanceTimersByTimeAsync(3000); await p1.updateComplete;
    expect(p1.shadowRoot!.textContent).toContain('状态待确认');
    p1.remove();
    const fresh = await mount();
    await vi.advanceTimersByTimeAsync(3000);
    expect(fresh.runTracker.runs.get(42)).toMatchObject({ runId: 'run-42', status: 'running' });
    expect(authFetch.mock.calls.filter(([u]) => u.endsWith('/run'))).toHaveLength(1);
    fresh.remove();

    // Dialog closes while POST pending
    const p2 = await mount(); p2.openTriggerDialog(job);
    const d = deferred<unknown>();
    authFetch.mockImplementationOnce(() => d.promise);
    const pending = p2.confirmTrigger(); p2.closeTriggerDialog();
    d.resolve(res({ jobId: 42, runId: 'run-42', status: 'queued' }, 202)); await pending;
    await vi.advanceTimersByTimeAsync(3000);
    expect(authFetch).toHaveBeenCalledWith('/api/cron/jobs/42/runs/run-42', expect.anything());
    p2.remove();

    // Two runs aborted on unmount
    const p3 = await mount(); await submit(p3); await submit(p3, 43);
    authFetch.mockImplementation(async (_u: string, o: RequestInit) => new Promise((_r, rej) => o.signal?.addEventListener('abort', () => rej(new Error('aborted')))));
    await vi.advanceTimersByTimeAsync(3000);
    const signals = authFetch.mock.calls.filter(([u]) => u.includes('/runs/')).map(([, o]) => o.signal);
    expect(signals.slice(-2)).toHaveLength(2);
    p3.remove();
    expect(signals.slice(-2).every(s => s.aborted)).toBe(true);
    const afterRemove = authFetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(6000);
    expect(authFetch).toHaveBeenCalledTimes(afterRemove);
  });

  it('recovers dropped POST via requestKey, reuses key on explicit retry, handles 403, legacy log semantics, and no-op trigger', async () => {
    const p1 = await mount();
    authFetch.mockRejectedValueOnce(new Error('offline')); await submit(p1);
    const key = p1.runTracker.runs.get(42).requestKey;
    authFetch.mockImplementation(async (u: string) => u === '/api/cron/jobs' ? res([job]) : res({ jobId: 42, runId: 'original', status: 'failed', completion: { summary: 'failure evidence' } }));
    await vi.advanceTimersByTimeAsync(3000);
    expect(authFetch).toHaveBeenCalledWith(`/api/cron/jobs/42/runs?requestKey=${key}`, expect.anything());
    expect(p1.runTracker.runs.get(42)).toMatchObject({ runId: 'original', status: 'failed', summary: 'failure evidence' });
    p1.remove();

    // Explicit retry reuses Idempotency header
    localStorage.clear();
    localStorage.setItem('permissions', JSON.stringify(['cron:view', 'cron:manage']));
    authFetch.mockClear();
    authFetch.mockImplementation(async (u: string) => u === '/api/cron/jobs' ? res([job]) : res({ jobId: 42, runId: 'run-42', status: 'queued' }, 202));
    const p2 = await mount();
    authFetch.mockRejectedValueOnce(new Error('offline')); await submit(p2); await submit(p2);
    const posts = authFetch.mock.calls.filter(([u]) => u.endsWith('/run'));
    expect(posts.at(-2)![1].headers).toEqual(posts.at(-1)![1].headers);
    p2.remove();

    // 403 stays retryable without polling + legacy log semantics + empty trigger
    localStorage.clear();
    localStorage.setItem('permissions', JSON.stringify(['cron:view', 'cron:manage']));
    const p3 = await mount();
    authFetch.mockClear();
    await p3.confirmTrigger(); expect(authFetch).not.toHaveBeenCalled();
    authFetch.mockResolvedValueOnce(res({ error: '无执行权限' }, 403));
    await submit(p3); expect(p3.triggerError).toBe('无执行权限');
    await vi.advanceTimersByTimeAsync(3000);
    expect(authFetch.mock.calls.some(([u]) => u.includes('/runs'))).toBe(false);
    await submit(p3); expect(showToast).toHaveBeenCalledWith('已触发执行，可在「执行记录」中查看最新运行结果');
    authFetch.mockResolvedValueOnce(res({ logs: [{ id: 1, job_id: 42, run_id: null, status: 'success', started_at: '2026-10-03T00:00:00Z', finished_at: '2026-10-03T00:01:00Z' }] }));
    await p3.openLogViewer(job); await p3.updateComplete;
    expect(p3.shadowRoot!.textContent).toContain('旧成功（仅 runner 结束）');
  });

  it.each([
    { result: '暂无执行记录', body: { logs: [], total: 0 } },
    { result: '保留的执行失败回执', body: { logs: [{ id: 2, job_id: 42, run_id: 'owned-run', status: 'failed', started_at: '2026-11-25T04:28:20.000Z', finished_at: '2026-11-25T04:28:21.000Z', error_message: '保留的执行失败回执' }], total: 1 } },
    { result: '运行编号 cancelled-run', body: { logs: [], total: 0, cancellations: [{ runId: 'cancelled-run', triggeredBy: null, startedAt: '2026-11-25T04:28:20.000Z', runnerFinishedAt: '2026-11-25T04:28:21.000Z', errorCode: 'CRON_OWNER_PERMISSION_REVOKED' }] } },
  ])('MAX-715 retries only the same paginated read in the existing dialog ($result)', async ({ body, result }) => {
    const page = await mount();
    authFetch.mockClear().mockResolvedValueOnce(res({}, 503)).mockResolvedValueOnce(res(body));
    await page.openLogViewer(job); await page.updateComplete;
    const dialog = page.shadowRoot!.querySelector('app-dialog')!;
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('加载日志失败');
    expect(dialog.textContent).not.toContain('暂无执行记录');
    const retry = [...dialog.querySelectorAll('button')].find(b => b.textContent?.trim() === '重试')!;
    retry.focus(); retry.click();
    expect(page.shadowRoot!.activeElement).toBe(dialog.querySelector('.log-viewer-results'));
    await vi.waitFor(() => expect(dialog.textContent).toContain(result));
    expect(page.shadowRoot!.querySelector('app-dialog')).toBe(dialog);
    expect(dialog.textContent?.includes('暂无执行记录')).toBe(result === '暂无执行记录');
    expect(authFetch.mock.calls.map(([u, o]) => [u, o?.method ?? 'GET'])).toEqual([['/api/cron/jobs/42/logs?limit=100', 'GET'], ['/api/cron/jobs/42/logs?limit=100', 'GET']]);
  });

  it('MAX-715 ignores late log responses on job switch and clears dialog on session/permission revocation', async () => {
    const page = await mount();
    const d1 = deferred<unknown>();
    authFetch.mockImplementationOnce(() => d1.promise);
    const first = page.openLogViewer(job);
    const sig1 = authFetch.mock.lastCall?.[1]?.signal as AbortSignal;
    authFetch.mockResolvedValueOnce(res({ logs: [{ id: 2, result_summary: '第二项的记录' }] }));
    await page.openLogViewer({ ...job, id: 43, name: '第二项' });
    expect(sig1.aborted).toBe(true);
    d1.resolve(res({ logs: [{ id: 1, result_summary: '第一项的记录' }] }));
    await first; await page.updateComplete;
    expect(page.shadowRoot!.querySelector('app-dialog')!.textContent).toContain('第二项的记录');
    expect(page.shadowRoot!.querySelector('app-dialog')!.textContent).not.toContain('第一项的记录');

    for (const event of ['slide-session-expired', 'slide-permissions-loaded']) {
      localStorage.setItem('permissions', JSON.stringify(['cron:view', 'cron:manage']));
      const p = await mount();
      authFetch.mockResolvedValueOnce(res({ logs: [{ id: 1, result: '撤权前日志' }], total: 1 }));
      await p.openLogViewer(job); await p.updateComplete;
      expect(p.shadowRoot!.textContent).toContain('撤权前日志');
      const d = deferred<unknown>();
      authFetch.mockImplementationOnce(() => d.promise);
      const pending = p.loadLogViewer();
      const sig = authFetch.mock.lastCall?.[1]?.signal as AbortSignal;
      localStorage.setItem('permissions', JSON.stringify(['cron:manage']));
      window.dispatchEvent(new Event(event));
      expect(sig.aborted).toBe(true);
      d.resolve(res({ logs: [{ id: 2, result: '已撤权的晚到日志' }], total: 1 }));
      await pending; await p.updateComplete;
      expect(p.logViewerJob).toBeNull(); expect(p.viewerLogs).toEqual([]);
      expect(p.shadowRoot!.textContent).not.toContain('已撤权的晚到日志');
      p.remove();
    }
  });
});

describe('Cron creation, display and draft script testing', () => {
  beforeEach(() => {
    localStorage.clear(); localStorage.setItem('permissions', JSON.stringify(['cron:manage', 'cron:view']));
    authFetch.mockReset(); showToast.mockReset();
    authFetch.mockImplementation(async () => res([]));
  });
  afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

  it('handles create lifecycle, load/loading states, permissions, filter fallback, retired jobs, and read-only timezones', async () => {
    // Full create -> fail -> succeed -> delete -> recreate (#427)
    const p1 = await mount();
    expect(p1.shadowRoot!.querySelector('app-empty-state')).not.toBeNull();
    const createBtn = () => p1.shadowRoot!.querySelector<HTMLButtonElement>('.page-header button')!;
    expect(createBtn().disabled).toBe(false); createBtn().click(); await p1.updateComplete;
    expect(p1.shadowRoot!.querySelector('app-dialog')).not.toBeNull();
    p1.closeFormDialog(); await p1.updateComplete;
    await p1.openCreateDialog(); await Promise.resolve();
    p1.formName = '首个任务'; p1.formTaskDescription = '检查目标实例的数据库运行状态';
    authFetch.mockResolvedValueOnce(res({ error: '保存失败' }, 500));
    await p1.saveTask(); await p1.updateComplete;
    expect(p1.showCreateDialog).toBe(true); expect(p1.formError).toBe('保存失败');
    authFetch.mockImplementation(async (u, o) => u === '/api/cron/jobs' && !o ? res([job]) : res({}));
    await p1.saveTask(); await vi.waitFor(() => expect(p1.jobs).toHaveLength(1)); await p1.updateComplete;
    expect(p1.shadowRoot!.querySelectorAll('.table-row')).toHaveLength(1);
    authFetch.mockImplementation(async () => res([]));
    p1.confirmDelete(job); await p1.executeDelete(); await vi.waitFor(() => expect(p1.jobs).toHaveLength(0)); await p1.updateComplete;
    createBtn().click(); await p1.updateComplete; expect(p1.shadowRoot!.querySelector('app-dialog')).not.toBeNull();
    p1.remove();

    // HTTP errors & loading distinct from empty
    for (const status of [401, 403, 500]) {
      authFetch.mockResolvedValue(res({}, status));
      const pe = await mount();
      expect(pe.shadowRoot!.textContent).toContain('加载定时任务失败');
      expect(pe.shadowRoot!.querySelector('app-empty-state')).toBeNull();
      pe.remove();
    }
    authFetch.mockImplementation(() => new Promise(() => {}));
    const pl = document.createElement('cron-jobs-settings') as Page; document.body.append(pl); await pl.updateComplete;
    expect(pl.shadowRoot!.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe('正在加载定时任务');
    expect(pl.shadowRoot!.querySelector('app-empty-state')).toBeNull();
    pl.remove();

    // Permissions & revocation + #653 agent filter fallback
    authFetch.mockImplementation(async () => res([]));
    localStorage.removeItem('permissions');
    const pp = await mount();
    expect(pp.shadowRoot!.querySelector<HTMLButtonElement>('.page-header button')!.disabled).toBe(true);
    localStorage.setItem('permissions', JSON.stringify(['cron:*'])); window.dispatchEvent(new Event('slide-permissions-loaded'));
    await pp.updateComplete; await pp.openCreateDialog(); expect(pp.showCreateDialog).toBe(true);
    localStorage.setItem('permissions', JSON.stringify(['cron:view'])); window.dispatchEvent(new Event('slide-permissions-loaded'));
    await pp.updateComplete; expect(pp.showCreateDialog).toBe(false);
    authFetch.mockClear(); await pp.saveTask(); expect(authFetch).not.toHaveBeenCalled();

    pp.jobs = [{ ...job }, { ...job, id: 2, task_type: null }, { ...job, id: 3, task_type: 'agent' }, { ...job, id: 4, task_type: 'script' }];
    pp.filterMode = 'agent'; await pp.updateComplete;
    expect(pp.filteredJobs.map((j: any) => j.id)).toEqual([42, 2, 3]);
    expect(pp.shadowRoot!.querySelectorAll('.table-row')).toHaveLength(3);
    pp.filterMode = 'script'; expect(pp.filteredJobs.map((j: any) => j.id)).toEqual([4]);
    pp.remove();

    // Retired jobs & read-only timezone display
    localStorage.setItem('permissions', JSON.stringify(['cron:manage', 'cron:view']));
    const retiredLog = { ...job, id: 11, name: '数据库日志采集', enabled: false, retired: true, retired_reason: 'SLIDE_MONITORING_CUTOVER' };
    const retiredSql = { ...job, id: 12, name: '旧实例脚本', task_type: 'script', target_instance_id: 9, enabled: false, retired: true, retired_reason: 'DATABASE_INVESTIGATION_ONLY' };
    authFetch.mockResolvedValueOnce(res([retiredLog, retiredSql]));
    const pr = await mount();
    for (const row of pr.shadowRoot!.querySelectorAll('.table-row')) {
      expect(row.textContent).toContain('已退役'); expect(row.textContent).toContain('执行记录');
      expect([...row.querySelectorAll('button')].map(b => b.textContent?.trim())).not.toContain('执行');
      expect(row.querySelector('button[title="编辑"]')).toBeNull();
      expect(row.querySelector('button[title="删除"]')).toBeNull();
      expect((row.querySelector('app-toggle') as any).disabled).toBe(true);
    }
    authFetch.mockClear();
    await pr.toggleJob(retiredLog); pr.openTriggerDialog(retiredSql); pr.openEditDialog(retiredSql); pr.confirmDelete(retiredSql);
    expect([pr.triggerDialogOpen, pr.showCreateDialog, pr.deleteConfirmOpen]).toEqual([false, false, false]);
    expect(authFetch).not.toHaveBeenCalled();
    pr.remove();

    localStorage.setItem('permissions', JSON.stringify(['cron:view']));
    authFetch.mockResolvedValueOnce(res([
      { ...job, id: 1, name: 'UTC 任务', cron_expr: '0 9 * * *', timezone: 'UTC', next_run_at: '2026-10-04T09:00:00Z' },
      { ...job, id: 2, name: '上海任务', cron_expr: '0 9 * * *', timezone: 'Asia/Shanghai', next_run_at: '2026-10-04T01:00:00Z' },
    ]));
    const pv = await mount();
    expect(pv.shadowRoot!.textContent).toMatch(/每天 09:00 UTC.*每天 09:00 Asia\/Shanghai/s);
    expect([...pv.shadowRoot!.querySelectorAll('button')].map(b => b.textContent?.trim())).not.toContain('执行');
    pv.openTriggerDialog(job); expect(pv.triggerDialogOpen).toBe(false);
  });

  it.each([
    [0, 'danger', '0%'], [0.3, 'danger', '30%'], [0.4999, 'danger', '50%'],
    [0.5, 'warn', '50%'], [0.7999, 'warn', '80%'], [0.8, 'ok', '80%'], [1, 'ok', '100%'],
    [undefined, '', '未知'], [null, '', '未知'], [NaN, '', '未知'], [Infinity, '', '未知'], [-0.1, '', '未知'], [1.1, '', '未知'], ['0.9', '', '未知'],
  ])('renders coverage %s with %s severity (#426)', async (coverage, severity, label) => {
    const page = await mount(); page.logViewerJob = job;
    page.viewerLogs = [{ id: 1, status: 'success', started_at: '2026-11-13T00:00:00Z', structured_result: { instances: {}, coverage_rate: coverage } }];
    await page.updateComplete;
    const stat = [...page.shadowRoot!.querySelectorAll('.sr-stat')].find(el => el.textContent!.includes('覆盖率'))!;
    expect(stat.querySelector('.sr-stat-value')!.textContent).toBe(label);
    expect(['ok', 'warn', 'danger'].filter(v => stat.classList.contains(v))).toEqual(severity ? [severity] : []);
  });

  it('creates platform-DB SQL scripts, switches script->agent cleanly, ignores delayed script loads, and preserves bindings on metadata edits', async () => {
    // Platform-DB script creation
    const p1 = await mount();
    await p1.openCreateDialog(); await p1.updateComplete;
    p1.formName = '平台统计脚本'; p1.formTaskType = 'script'; p1.scriptEditorContent = 'SELECT 1 AS ok';
    await p1.updateComplete;
    expect(p1.shadowRoot!.querySelector('select[aria-label="目标实例"]')).toBeNull();
    expect(p1.shadowRoot!.textContent).toContain('Slide 平台自身数据库');
    expect(p1.shadowRoot!.textContent).not.toContain('测试执行');
    authFetch.mockClear();
    authFetch.mockImplementation(async (u: string, o?: RequestInit) => {
      if (u === '/api/cron/scripts' && o?.method === 'POST') return res({ id: 77 }, 201);
      if (u === '/api/cron/jobs' && o?.method === 'POST') return res({ id: 88 }, 201);
      return res([]);
    });
    await p1.saveTask();
    const jobPost = authFetch.mock.calls.find(([u, o]) => u === '/api/cron/jobs' && o?.method === 'POST')!;
    expect(JSON.parse(jobPost[1].body)).toMatchObject({ task_type: 'script', script_id: 77, target_instance_id: null });
    p1.remove();

    // Switch script -> agent omits script_id
    const scriptJob = { ...job, id: 20, name: '平台脚本', task_type: 'script', script_id: 77, script_binding: { version: 1, scriptId: 77, targetInstanceId: null, content: 'SELECT 7 AS qualified_value' }, target_instance_id: null, task_description: 'SELECT 7 AS qualified_value', enabled: false };
    authFetch.mockImplementation(async (u: string) => u === '/api/cron/jobs' ? res([scriptJob]) : res([]));
    const p2 = await mount();
    p2.openEditDialog(scriptJob); await p2.updateComplete;
    p2.formTaskType = 'agent'; p2.formTaskDescription = '每天生成一次平台任务状态摘要'; await p2.updateComplete;
    authFetch.mockClear();
    authFetch.mockImplementation(async (u: string, o?: RequestInit) => u === '/api/cron/jobs/20' && o?.method === 'PUT' ? res({ message: '更新成功' }) : res([]));
    await p2.saveTask();
    const put20 = JSON.parse(authFetch.mock.calls.find(([u, o]) => u === '/api/cron/jobs/20' && o?.method === 'PUT')![1].body);
    expect(put20).toMatchObject({ task_type: 'agent', task_description: '每天生成一次平台任务状态摘要' });
    expect('script_id' in put20).toBe(false);
    p2.remove();

    // Delayed script load ignored across edit dialog switches + disabled while loading
    const jobA = { ...job, id: 14, name: '任务A', task_type: 'script', script_id: 101, target_instance_id: null };
    const jobB = { ...job, id: 15, name: '任务B', task_type: 'script', script_id: 102, target_instance_id: null };
    const dA = deferred<unknown>(); let sigA!: AbortSignal;
    authFetch.mockImplementation(async (u: string, o?: RequestInit) => {
      if (u === '/api/cron/jobs') return res([jobA, jobB]);
      if (u === '/api/cron/scripts/101') { sigA = o?.signal as AbortSignal; return dA.promise; }
      if (u === '/api/cron/scripts/102') return res({ id: 102, content: "SELECT 'from_b' AS v", target_db_type: 'mysql' });
      return res([]);
    });
    const p3 = await mount();
    p3.openEditDialog(jobA); await p3.updateComplete;
    expect(p3.scriptLoading).toBe(true);
    expect(p3.shadowRoot!.querySelector<HTMLButtonElement>('app-dialog .btn-primary')!.disabled).toBe(true);
    await p3.saveTask();
    expect(authFetch.mock.calls.some(([u, o]) => u === '/api/cron/jobs/14' && o?.method === 'PUT')).toBe(false);
    p3.closeFormDialog(); expect(sigA.aborted).toBe(true);
    p3.openEditDialog(jobB);
    await vi.waitFor(() => expect(p3.scriptEditorContent).toBe("SELECT 'from_b' AS v"));
    dA.resolve(res({ id: 101, content: "SELECT 'from_a' AS v", target_db_type: 'mysql' }));
    await Promise.resolve(); await p3.updateComplete;
    expect(p3.scriptEditorContent).toBe("SELECT 'from_b' AS v");
    p3.remove();

    // Bound snapshot preserved on metadata-only edit & empty cron_expr blocked
    const boundJob = { ...job, id: 17, name: '绑定脚本任务', description: 'old', task_type: 'script', script_id: 77, script_binding: { version: 1, scriptId: 77, targetInstanceId: null, content: "SELECT 'bound_version' AS col" }, target_instance_id: null, task_description: "SELECT 'bound_version' AS col" };
    authFetch.mockImplementation(async (u: string) => u === '/api/cron/jobs' ? res([boundJob]) : u === '/api/cron/scripts/77' ? res({ id: 77, content: "SELECT 'source_version' AS col", target_db_type: 'mysql' }) : res([]));
    const p4 = await mount();
    p4.openEditDialog(boundJob); await p4.updateComplete;
    expect(p4.scriptEditorContent).toBe("SELECT 'bound_version' AS col");
    authFetch.mockClear(); p4.formCronExpr = '   '; await p4.saveTask();
    expect(p4.formError).toContain('Cron 表达式不能为空'); expect(authFetch).not.toHaveBeenCalled();

    p4.formCronExpr = '0 * * * *'; p4.formDescription = 'new description only';
    authFetch.mockImplementation(async (u: string, o?: RequestInit) => u === '/api/cron/jobs/17' && o?.method === 'PUT' ? res({ message: '更新成功' }) : res([]));
    await p4.saveTask();
    expect(authFetch.mock.calls.some(([u, o]) => u.startsWith('/api/cron/scripts/') && o?.method === 'PUT')).toBe(false);
    const put17 = JSON.parse(authFetch.mock.calls.find(([u, o]) => u === '/api/cron/jobs/17' && o?.method === 'PUT')![1].body);
    expect(put17.description).toBe('new description only');
    for (const k of ['script_id', 'task_type', 'target_instance_id']) expect(k in put17).toBe(false);
  });
});
