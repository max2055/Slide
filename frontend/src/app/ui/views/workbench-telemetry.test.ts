import { describe, expect, it } from 'vitest';
import {
  cleanListSummary,
  deriveClosureStage,
  filterRealGaps,
  formatCompactDateTime,
  formatOngoingDuration,
  formatRelativeTime,
} from './workbench-telemetry.ts';

describe('workbench-telemetry helpers', () => {
  it('filters legacy boilerplate gaps while keeping real investigation gaps', () => {
    const gaps = filterRealGaps([
      '以上仅表示工具检查与返回内容；观测范围、缺失或过期的证据仍需核对。',
      '模型分析未发布：最终输出格式、字段限制或本次有效证据引用不符合要求；原始回执已保留，不自动修复或重放。',
      '缺少慢查询阈值与连接上限对照样本',
      '  ',
    ]);
    expect(gaps).toEqual(['缺少慢查询阈值与连接上限对照样本']);
  });

  it('cleans raw SHA256 noise and numbered prefixes from list summaries', () => {
    const cleaned = cleanListSummary(
      '1. 现状：根分区使用率 81%。 原始输出 SHA256: aa2393bee9a2743f15d6be0b298a0050a731eae96242714126fb2c343a52255d。\n已保留 6 项检查记录；根因与业务恢复尚未验证。',
    );
    expect(cleaned).toBe('根分区使用率 81%。');
  });

  it('formats relative update and ongoing durations honestly for invalid inputs', () => {
    const now = Date.parse('2026-12-30T12:00:00.000Z');
    expect(formatRelativeTime(now - 30_000, now)).toBe('刚刚更新');
    expect(formatRelativeTime(now - 10 * 60_000, now)).toBe('10 分钟前更新');
    expect(formatRelativeTime(now - 5 * 3600_000, now)).toBe('5 小时前更新');
    expect(formatRelativeTime(now - 3 * 86400_000, now)).toBe('3 天前更新');
    expect(formatRelativeTime('invalid', now)).toBe('时间未知');

    expect(formatOngoingDuration(now - 3 * 86400_000, now)).toBe('已持续 3 天');
    expect(formatOngoingDuration(null, now)).toBe('时长未知');
    expect(formatCompactDateTime('invalid')).toBe('—');
  });

  it('derives closure stages across running, partial, verify, approve, and closed buckets', () => {
    expect(deriveClosureStage({ activeRequestId: 'req-1' })).toMatchObject({ bucket: 'running', step: 2, ctaLabel: '查看进度' });
    expect(deriveClosureStage({ derivedRunState: 'partial', lifecycle: 'waiting' })).toMatchObject({ bucket: 'partial', step: 2, ctaLabel: '继续分析' });
    expect(deriveClosureStage({ derivedRunState: 'completed', lifecycle: 'waiting', hasResult: true })).toMatchObject({ bucket: 'verify', step: 3, ctaLabel: '进入核实' });
    expect(deriveClosureStage({ kind: 'approve', lifecycle: 'waiting' })).toMatchObject({ bucket: 'verify', step: 3, ctaLabel: '审批计划' });
    expect(deriveClosureStage({ lifecycle: 'closed', problemStatus: 'resolved' })).toMatchObject({ bucket: 'closed', step: 4, ctaLabel: '查看记录' });
    expect(deriveClosureStage({ lifecycle: 'closed', problemStatus: 'unconfirmed', hasResult: true })).toMatchObject({ bucket: 'closed', step: 3, stageText: '已关闭（未验恢复）' });
  });
});
