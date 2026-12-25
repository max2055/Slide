import { describe, expect, it } from 'vitest';
import {
  COMPOSITE_INVESTIGATION_PROFILE, INVESTIGATION_PROFILES, MYSQL_INVESTIGATION_PROFILE,
  OPS_CASE_PROFILE, POSTGRES_INVESTIGATION_PROFILE, investigationProfileHash, resolveInvestigationProfile,
} from './profiles.js';
import { summarizeMysqlLockWaitChains, type MysqlLockWaitEdge } from './mysql-activity-tool.js';
import { projectMetricSeries } from '../monitoring/hertzbeat/metric-projection.js';
import { investigationToolContextResult } from './executor.js';

export interface MySqlIncidentObservation {
  sessionCurve: readonly number[];
  alertsFired: number;
  sleepCount?: number;
  waitingTransactions?: number;
  waitEdgeCount?: number;
  rootBlockerSessionId?: string | null;
  blockedObject?: string | null;
  liveWaitQueryObservedAt?: string;
  incidentWindowEndedAt?: string;
}

export type IncidentClassification =
  | 'idle_connections_explained'
  | 'row_lock_blocking_confirmed'
  | 'insufficient_evidence_ambiguous_curve'
  | 'insufficient_evidence_scene_vanished';

export function evaluateMySqlIncidentEvidence(obs: MySqlIncidentObservation): {
  classification: IncidentClassification;
  distinguishable: boolean;
  affectedWaitingTransactions: number | null;
  gaps: string[];
} {
  const hasLockGraph = typeof obs.waitingTransactions === 'number' && typeof obs.waitEdgeCount === 'number';
  if (obs.liveWaitQueryObservedAt && obs.incidentWindowEndedAt
    && Date.parse(obs.liveWaitQueryObservedAt) > Date.parse(obs.incidentWindowEndedAt)
    && (!hasLockGraph || obs.waitingTransactions === 0)) {
    return { classification: 'insufficient_evidence_scene_vanished', distinguishable: false, affectedWaitingTransactions: null, gaps: ['LIVE_OBSERVATION_AFTER_INCIDENT_WINDOW'] };
  }
  if (!hasLockGraph) {
    return { classification: 'insufficient_evidence_ambiguous_curve', distinguishable: false, affectedWaitingTransactions: null, gaps: ['MISSING_LOCK_WAIT_GRAPH'] };
  }
  if (obs.waitingTransactions! > 0) {
    return { classification: 'row_lock_blocking_confirmed', distinguishable: true, affectedWaitingTransactions: obs.waitingTransactions!, gaps: obs.rootBlockerSessionId ? [] : ['ROOT_BLOCKER_UNIDENTIFIED'] };
  }
  if ((obs.sleepCount ?? 0) > 0) {
    return { classification: 'idle_connections_explained', distinguishable: true, affectedWaitingTransactions: 0, gaps: ['POOL_CONFIG_UNOBSERVED'] };
  }
  return { classification: 'insufficient_evidence_ambiguous_curve', distinguishable: false, affectedWaitingTransactions: 0, gaps: ['NO_DISTINGUISHING_EVIDENCE'] };
}

describe('1A MySQL A–D offline incident truth fixtures', () => {
  const curveOnly: MySqlIncidentObservation = { sessionCurve: [4, 16, 16, 4, 4], alertsFired: 1 };

  it('A vs B: identical curves without lock-wait evidence must retain ambiguity', () => {
    const [evalA, evalB] = [evaluateMySqlIncidentEvidence(curveOnly), evaluateMySqlIncidentEvidence({ ...curveOnly })];
    expect(evalA.classification).toBe('insufficient_evidence_ambiguous_curve');
    expect(evalB.classification).toBe('insufficient_evidence_ambiguous_curve');
    expect(evalA.distinguishable).toBe(false);
    expect(evalB.distinguishable).toBe(false);
  });

  it('A vs B: direct session-state and lock-wait evidence separates idle connections from row-lock blocking without conflating edge counts', () => {
    const withEvidenceA = evaluateMySqlIncidentEvidence({ ...curveOnly, sleepCount: 12, waitingTransactions: 0, waitEdgeCount: 0 });
    const withEvidenceB = evaluateMySqlIncidentEvidence({ ...curveOnly, sleepCount: 1, waitingTransactions: 7, waitEdgeCount: 28, rootBlockerSessionId: '30', blockedObject: 'orders.PRIMARY:1' });
    expect(withEvidenceA.classification).toBe('idle_connections_explained');
    expect(withEvidenceA.gaps).toContain('POOL_CONFIG_UNOBSERVED');
    expect(withEvidenceB.classification).toBe('row_lock_blocking_confirmed');
    expect(withEvidenceB.affectedWaitingTransactions).toBe(7);
  });

  it('C: below-threshold blocking with zero alerts still confirms blocking when direct wait evidence is present', () => {
    const evalC = evaluateMySqlIncidentEvidence({ sessionCurve: [6, 3], alertsFired: 0, waitingTransactions: 1, waitEdgeCount: 1, rootBlockerSessionId: '41', blockedObject: 'orders.PRIMARY:1' });
    expect(evalC.classification).toBe('row_lock_blocking_confirmed');
    expect(evalC.affectedWaitingTransactions).toBe(1);
  });

  it('B & order-independence: production summarizeMysqlLockWaitChains deduplicates 28 edges across 7 waiting transactions and stays invariant under edge permutation', () => {
    const mkEdge = (w: string, b: string, obj = 'orders.PRIMARY'): MysqlLockWaitEdge => ({
      waiting_session_id: w, waiting_trx_id: w, waiting_state: 'updating', blocking_session_id: b, blocking_trx_id: b,
      blocking_command: 'Sleep', blocking_state: null, blocking_trx_started: '2026-11-29T04:29:00.000Z',
      blocking_trx_age_seconds: 45, object_schema: 'shop', object_name: obj, index_name: 'PRIMARY', lock_type: 'RECORD', lock_mode: 'X',
    });
    const edges: MysqlLockWaitEdge[] = [];
    for (let i = 1; i <= 7; i++) {
      edges.push(mkEdge(`w${i}`, 's30'));
      for (let j = 1; j < i; j++) edges.push(mkEdge(`w${i}`, `w${j}`));
    }
    expect(edges).toHaveLength(28);
    const summaryB = summarizeMysqlLockWaitChains(edges, false);
    expect(summaryB.has_cycle).toBe(false);
    expect(summaryB.graph_complete).toBe(true);
    expect(summaryB.root_blockers).toHaveLength(1);
    expect(summaryB.root_blockers[0]).toMatchObject({ session_id: 's30', command: 'Sleep', blocked_session_count: 7 });

    const order1 = summarizeMysqlLockWaitChains([mkEdge('A', 'B'), mkEdge('B', 'A'), mkEdge('A', 'C')]);
    const order2 = summarizeMysqlLockWaitChains([mkEdge('A', 'C'), mkEdge('B', 'A'), mkEdge('A', 'B')]);
    expect(order1.has_cycle).toBe(true);
    expect(order2.has_cycle).toBe(true);
    expect(order1.root_blockers.map(r => r.blocked_session_count)).toEqual([2]);
    expect(order2.root_blockers.map(r => r.blocked_session_count)).toEqual([2]);

    const truncated = summarizeMysqlLockWaitChains([mkEdge('A', 'C')], true);
    expect(truncated.graph_complete).toBe(false);
    expect(truncated.uncertainty_note).toBe('WAIT_GRAPH_TRUNCATED_COUNTS_AND_CYCLES_MAY_BE_INCOMPLETE');
  });

  it('D: two-phase replay retains unknown after scene vanishes, then surfaces historical peak via production preview pipeline', () => {
    const postIncidentLive = evaluateMySqlIncidentEvidence({
      ...curveOnly, waitingTransactions: 0, waitEdgeCount: 0,
      incidentWindowEndedAt: '2026-11-29T04:30:08.487Z', liveWaitQueryObservedAt: '2026-11-29T04:35:00.000Z',
    });
    expect(postIncidentLive.classification).toBe('insufficient_evidence_scene_vanished');
    expect(postIncidentLive.gaps).toContain('LIVE_OBSERVATION_AFTER_INCIDENT_WINDOW');

    const start = Date.parse('2026-11-29T04:20:00.000Z');
    const projected = projectMetricSeries([{ dimension: 'mysql-101', points: [4, 4, 16, 16, 4, 4].map((value, idx) => ({ time: start + idx * 60_000, value })) }], { maxTotalPoints: 60, focus: 'balanced', window: { from: start, to: start + 360_000 } });
    const preview = JSON.parse(String(investigationToolContextResult({
      success: true, status: 'success',
      data: { source: 'hertzbeat', resource: { type: 'instance', id: 101 }, status: 'available', truncated: false, metrics: [{ id: 'mysql.threads.connected', unit: 'count', coverage: 'observed', status: 'available', series: projected.series }] },
    }, 'call-d', 'ops', 'query_metrics')));
    expect(preview.data.evidenceOmitted).toBeUndefined();
    expect(preview.data.metrics[0].series[0].projectionSummary.peak).toEqual({ time: start + 120_000, value: 16 });
  });
});

describe('1B Investigation profile v1–v4 compatibility hashes remain immutable', () => {
  it('resolves all historical v1–v4 profiles with pinned frozen hashes and distinct v5', () => {
    const [v1Ops, v1Sys, v2, v3, v4, v5] = [
      resolveInvestigationProfile('ops', 1), resolveInvestigationProfile('system', 1),
      resolveInvestigationProfile('ops', 2), resolveInvestigationProfile('ops', 3),
      resolveInvestigationProfile('ops', 4), resolveInvestigationProfile('ops', 5),
    ];
    expect([v1Ops, v1Sys, v2, v3, v4, v5]).toEqual([
      INVESTIGATION_PROFILES.ops, INVESTIGATION_PROFILES.system, OPS_CASE_PROFILE,
      POSTGRES_INVESTIGATION_PROFILE, MYSQL_INVESTIGATION_PROFILE, COMPOSITE_INVESTIGATION_PROFILE,
    ]);
    expect(investigationProfileHash(v1Ops)).toBe('d96e02206b6fc4bc65198fec701fd64a220fcf796edfa3fc1aba6ba45956b2af');
    expect(investigationProfileHash(v1Sys)).toBe('54659cfa87ca4ff207844711d4ea6809a5685a22d0f69e271247aea416e65da4');
    expect(new Set([v1Ops, v1Sys, v2, v3, v4, v5].map(investigationProfileHash)).size).toBe(6);
    expect(v1Ops.toolAllowlist).toHaveLength(7);
    expect(v2.toolAllowlist).toHaveLength(8);
    expect(v3.toolAllowlist).toHaveLength(8);
    expect(v4.toolAllowlist).toHaveLength(8);
    expect(v5.readonly).toBe(true);
    expect(() => resolveInvestigationProfile('system', 5)).toThrow('PROFILE_SUBJECT_UNSUPPORTED');
  });
});
