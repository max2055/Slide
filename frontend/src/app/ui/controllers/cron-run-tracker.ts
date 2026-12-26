import type { CronRunStatus } from '../../../api/generated/public-api.js';
import { authFetch } from '../../../api/index.js';
import { generateUUID } from '../uuid.ts';

export interface TrackedCronRun { jobId: number; requestKey: string; runId?: string; status: CronRunStatus | 'unconfirmed'; summary?: string; }
const active = (status: string) => ['queued', 'running', 'unconfirmed'].includes(status);

export class CronRunTracker {
  readonly runs = new Map<number, TrackedCronRun>();
  private timers = new Map<number, ReturnType<typeof setTimeout>>();
  private controllers = new Map<number, AbortController>();
  private stopped = true;
  private storageKey = '';
  constructor(private readonly changed: () => void) {}

  start(): void {
    this.stop(); this.stopped = false;
    let user: any; try { user = JSON.parse(localStorage.getItem('user') || 'null'); } catch {}
    this.storageKey = `slide:cron-runs:${user?.id ?? user?.userId ?? user?.username ?? 'session'}`;
    try {
      for (const entry of JSON.parse(localStorage.getItem(this.storageKey) || '[]')) {
        if (Number.isSafeInteger(entry.jobId) && typeof entry.requestKey === 'string') this.runs.set(entry.jobId, { ...entry, status: 'unconfirmed' });
      }
    } catch {}
    for (const run of this.runs.values()) if (active(run.status)) this.schedule(run.jobId);
    this.changed();
  }
  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    for (const controller of this.controllers.values()) controller.abort();
    this.timers.clear(); this.controllers.clear();
  }
  private publish(): void {
    try { localStorage.setItem(this.storageKey, JSON.stringify([...this.runs.values()].map(({ jobId, requestKey, runId, status }) => ({ jobId, requestKey, runId, status })))); } catch {}
    if (!this.stopped) this.changed();
  }
  private owns(run: TrackedCronRun, controller: AbortController): boolean {
    return !this.stopped && !controller.signal.aborted && this.controllers.get(run.jobId) === controller && this.runs.get(run.jobId) === run;
  }
  async trigger(jobId: number): Promise<void> {
    if (this.stopped || this.controllers.has(jobId) || (this.runs.get(jobId)?.runId && active(this.runs.get(jobId)!.status))) return;
    const prev = this.runs.get(jobId), run: TrackedCronRun = prev && active(prev.status) ? prev : { jobId, requestKey: generateUUID(), status: 'unconfirmed' };
    const timer = this.timers.get(jobId);
    if (timer !== undefined) { clearTimeout(timer); this.timers.delete(jobId); }
    const controller = new AbortController(); this.controllers.set(jobId, controller);
    this.runs.set(jobId, run); this.publish();
    try {
      const res = await authFetch(`/api/cron/jobs/${jobId}/run`, { method: 'POST', headers: { 'Idempotency-Key': run.requestKey }, signal: controller.signal });
      if (!this.owns(run, controller)) return;
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (!this.owns(run, controller)) return;
        if (res.status < 500) { this.runs.delete(jobId); this.publish(); }
        throw new Error(body.error || '触发失败');
      }
      const body = await res.json();
      if (!this.owns(run, controller)) return;
      if (body.jobId !== jobId || typeof body.runId !== 'string') throw new Error('运行状态待确认');
      Object.assign(run, { runId: body.runId, status: body.status }); this.publish();
    } finally {
      if (this.controllers.get(jobId) === controller) {
        this.controllers.delete(jobId);
        if (!this.stopped && this.runs.get(jobId) === run && active(run.status)) this.schedule(jobId);
      }
    }
  }
  private schedule(jobId: number): void {
    if (this.stopped || this.timers.has(jobId) || this.controllers.has(jobId)) return;
    const timer = setTimeout(() => { if (this.timers.get(jobId) === timer) { this.timers.delete(jobId); void this.poll(jobId); } }, 3000);
    this.timers.set(jobId, timer);
  }
  private async poll(jobId: number): Promise<void> {
    const run = this.runs.get(jobId);
    if (!run || this.stopped || this.controllers.has(jobId) || !active(run.status)) return;
    const controller = new AbortController(); this.controllers.set(jobId, controller);
    try {
      const url = run.runId ? `/api/cron/jobs/${jobId}/runs/${run.runId}` : `/api/cron/jobs/${jobId}/runs?requestKey=${encodeURIComponent(run.requestKey)}`;
      const res = await authFetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error('状态待确认');
      const body = await res.json();
      if (body.jobId !== jobId || (run.runId && body.runId !== run.runId)) throw new Error('状态待确认');
      if (!this.owns(run, controller)) return;
      Object.assign(run, { runId: body.runId, status: body.status, summary: body.completion?.summary });
    } catch { if (this.owns(run, controller)) run.status = 'unconfirmed'; }
    finally {
      if (this.owns(run, controller)) { this.controllers.delete(jobId); this.publish(); if (active(run.status)) this.schedule(jobId); }
    }
  }
}
