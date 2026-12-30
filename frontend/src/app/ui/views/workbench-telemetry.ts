// Shared presentation helpers for AI Workbench (待处理 & 全部调查).
// Pure formatting only: never fabricates unknown timestamps, counts, or health states.

export const LEGACY_LIST_GAPS = new Set([
  '以上仅表示工具检查与返回内容；观测范围、缺失或过期的证据仍需核对。',
  '没有可引用的有效检查证据，不能判断资源健康、根因或恢复。',
  '模型分析未发布：最终输出格式、字段限制或本次有效证据引用不符合要求；原始回执已保留，不自动修复或重放。',
  '本次未完成后续分析；执行部分完成与业务问题未解决分别记录。',
]);

export function filterRealGaps(gaps: readonly string[] | undefined | null): string[] {
  if (!Array.isArray(gaps)) return [];
  return gaps.map(g => (typeof g === 'string' ? g.trim() : '')).filter(g => Boolean(g) && !LEGACY_LIST_GAPS.has(g));
}

export function cleanListSummary(raw: string | null | undefined, maxLen = 120): string {
  if (!raw || !raw.trim()) return '';
  let text = raw
    .trim()
    .replace(/\s*原始输出\s*SHA256[:：]\s*[0-9a-f]{16,64}[。.]?/gi, '')
    .replace(/\n?已保留\s*\d+\s*项检查记录；根因与业务恢复尚未验证。?\s*$/, '')
    .replace(/\s+/g, ' ')
    .replace(/^(?:[1-9]\d?[.)、]|[(（][1-9]\d?[)）]|[①②③④⑤])\s*/, '')
    .replace(/^(?:现状|摘要|当前结论)[：:]\s*/, '')
    .trim();
  const chars = Array.from(text);
  if (chars.length <= maxLen) return text;
  const head = chars.slice(0, maxLen).join('');
  const boundary = /[。！？](?!$)/.exec(head.slice(48));
  return (boundary ? head.slice(0, 49 + boundary.index) : head) + '…';
}

export function formatRelativeTime(value: string | number | null | undefined, now = Date.now()): string {
  const ts = typeof value === 'number' ? value : value ? Date.parse(value) : NaN;
  if (!Number.isFinite(ts)) return '时间未知';
  const diffMs = Math.max(0, now - ts);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return '刚刚更新';
  if (mins < 60) return `${mins} 分钟前更新`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前更新`;
  const days = Math.floor(hours / 24);
  return `${days} 天前更新`;
}

export function formatOngoingDuration(startedAtMs: number | null | undefined, now = Date.now()): string {
  if (typeof startedAtMs !== 'number' || !Number.isFinite(startedAtMs)) return '时长未知';
  const diffMs = Math.max(0, now - startedAtMs);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return '刚刚触发';
  if (mins < 60) return `已持续 ${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `已持续 ${hours} 小时`;
  const days = Math.floor(hours / 24);
  return `已持续 ${days} 天`;
}

export function formatCompactDateTime(value: string | number | null | undefined): string {
  const ts = typeof value === 'number' ? value : value ? Date.parse(value) : NaN;
  if (!Number.isFinite(ts)) return '—';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export type ClosureTone = 'teal' | 'ok' | 'warn' | 'muted' | 'danger';
export interface ClosureStageView {
  bucket: 'running' | 'verify' | 'partial' | 'closed';
  step: 1 | 2 | 3 | 4;
  tone: ClosureTone;
  statusLabel: string;
  stageText: string;
  ctaLabel: string;
}

export function deriveClosureStage(input: {
  lifecycle?: string | null;
  activeRequestId?: string | null;
  derivedRunState?: string | null;
  problemStatus?: string | null;
  hasResult?: boolean;
  kind?: 'continue' | 'approve' | 'execute' | 'verify' | 'reconcile';
}): ClosureStageView {
  const active = Boolean(input.activeRequestId) || input.derivedRunState === 'running' || input.derivedRunState === 'queued';
  const ended = input.lifecycle === 'closed' || input.lifecycle === 'archived';
  const resolved = input.problemStatus === 'resolved';

  if (active) {
    return {
      bucket: 'running', step: 2, tone: 'teal',
      statusLabel: '调查中', stageText: '② 正在采集分析', ctaLabel: '查看进度',
    };
  }
  if (ended) {
    return {
      bucket: 'closed',
      step: resolved ? 4 : input.hasResult ? 3 : 2,
      tone: resolved ? 'ok' : 'muted',
      statusLabel: input.lifecycle === 'archived' ? '已归档' : '已关闭',
      stageText: resolved ? '④ 已验证恢复' : '已关闭（未验恢复）',
      ctaLabel: '查看记录',
    };
  }
  if (input.kind === 'approve') {
    return { bucket: 'verify', step: 3, tone: 'warn', statusLabel: '待审批', stageText: '③ 待审批处置', ctaLabel: '审批计划' };
  }
  if (input.kind === 'reconcile') {
    return { bucket: 'partial', step: 2, tone: 'warn', statusLabel: '待核对', stageText: '② 回执待核对', ctaLabel: '核对回执' };
  }
  if (input.derivedRunState === 'partial' || input.derivedRunState === 'failed' || input.derivedRunState === 'timed_out' || input.derivedRunState === 'unknown') {
    const label = input.derivedRunState === 'failed' ? '执行失败'
      : input.derivedRunState === 'timed_out' ? '执行超时'
      : input.derivedRunState === 'unknown' ? '回执未知' : '部分完成';
    return {
      bucket: 'partial', step: 2, tone: input.derivedRunState === 'failed' || input.derivedRunState === 'timed_out' ? 'danger' : 'warn',
      statusLabel: label, stageText: '② 结论待续', ctaLabel: '继续分析',
    };
  }
  if (resolved) {
    return { bucket: 'verify', step: 4, tone: 'ok', statusLabel: '已验证恢复', stageText: '④ 待关闭归档', ctaLabel: '进入核实' };
  }
  if (input.hasResult || input.derivedRunState === 'completed') {
    return { bucket: 'verify', step: 3, tone: 'ok', statusLabel: '待核实', stageText: '③ 核实/处置', ctaLabel: '进入核实' };
  }
  return { bucket: 'verify', step: 1, tone: 'muted', statusLabel: '待开始', stageText: '① 待采集证据', ctaLabel: '开始分析' };
}

export const PULSE_TREND_META: Record<'rising' | 'steady' | 'falling' | 'quiet', { label: string; cls: string }> = {
  rising: { label: '上升', cls: 'pulse-trend--rising' },
  steady: { label: '稳态', cls: 'pulse-trend--steady' },
  falling: { label: '回落', cls: 'pulse-trend--falling' },
  quiet: { label: '静默', cls: 'pulse-trend--quiet' },
};
