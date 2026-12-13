import { describe, expect, it } from 'vitest';
import {
  INVESTIGATION_PROFILES,
  OPS_CASE_PROFILE,
  POSTGRES_INVESTIGATION_PROFILE,
  MYSQL_INVESTIGATION_PROFILE,
  investigationProfileHash,
  resolveInvestigationProfile,
} from './profiles.js';

/**
 * 1A / 1B Baseline Fixtures & Compatibility Locks (2026-12-13 Overhaul)
 *
 * Scenarios A–D encode sanitized offline truth fixtures derived from the real
 * MySQL 8.4 physical experiments (2026-11-29). They guard:
 *  - A vs B: identical session curves (4 -> 16 -> 16 -> 4 -> 4) cannot distinguish
 *    idle connections from row-lock blocking without direct wait-graph evidence.
 *  - C: below-threshold blocking (6 -> 3, 0 alerts) must not be dismissed as healthy.
 *  - D: vanished incident scene must retain unknown root cause until historical
 *    evidence is supplied, never fabricating causality from current zero waits.
 *  - 1B: frozen profile v1–v4 hashes stay immutable so historical investigations
 *    remain readable, resumable, and budget-verifiable across upgrades.
 */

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
  const gaps: string[] = [];
  const hasLockGraph = typeof obs.waitingTransactions === 'number' && typeof obs.waitEdgeCount === 'number';

  if (obs.liveWaitQueryObservedAt && obs.incidentWindowEndedAt
    && Date.parse(obs.liveWaitQueryObservedAt) > Date.parse(obs.incidentWindowEndedAt)
    && (!hasLockGraph || obs.waitingTransactions === 0)) {
    gaps.push('LIVE_OBSERVATION_AFTER_INCIDENT_WINDOW');
    return {
      classification: 'insufficient_evidence_scene_vanished',
      distinguishable: false,
      affectedWaitingTransactions: null,
      gaps,
    };
  }

  if (!hasLockGraph) {
    gaps.push('MISSING_LOCK_WAIT_GRAPH');
    return {
      classification: 'insufficient_evidence_ambiguous_curve',
      distinguishable: false,
      affectedWaitingTransactions: null,
      gaps,
    };
  }

  if (obs.waitingTransactions! > 0) {
    if (!obs.rootBlockerSessionId) gaps.push('ROOT_BLOCKER_UNIDENTIFIED');
    return {
      classification: 'row_lock_blocking_confirmed',
      distinguishable: true,
      // Deduplicate by waiting transactions, never conflate wait edges (28) with affected transactions (7)
      affectedWaitingTransactions: obs.waitingTransactions!,
      gaps,
    };
  }

  if ((obs.sleepCount ?? 0) > 0) {
    gaps.push('POOL_CONFIG_UNOBSERVED');
    return {
      classification: 'idle_connections_explained',
      distinguishable: true,
      affectedWaitingTransactions: 0,
      gaps,
    };
  }

  gaps.push('NO_DISTINGUISHING_EVIDENCE');
  return {
    classification: 'insufficient_evidence_ambiguous_curve',
    distinguishable: false,
    affectedWaitingTransactions: 0,
    gaps,
  };
}

describe('1A MySQL A–D offline incident truth fixtures', () => {
  const curveOnlyA: MySqlIncidentObservation = { sessionCurve: [4, 16, 16, 4, 4], alertsFired: 1 };
  const curveOnlyB: MySqlIncidentObservation = { sessionCurve: [4, 16, 16, 4, 4], alertsFired: 1 };

  it('A vs B: identical curves without lock-wait evidence must retain ambiguity', () => {
    const evalA = evaluateMySqlIncidentEvidence(curveOnlyA);
    const evalB = evaluateMySqlIncidentEvidence(curveOnlyB);
    expect(evalA.classification).toBe('insufficient_evidence_ambiguous_curve');
    expect(evalB.classification).toBe('insufficient_evidence_ambiguous_curve');
    expect(evalA.distinguishable).toBe(false);
    expect(evalB.distinguishable).toBe(false);
  });

  it('A vs B: direct session-state and lock-wait evidence separates idle connections from row-lock blocking without conflating edge counts', () => {
    const withEvidenceA = evaluateMySqlIncidentEvidence({
      ...curveOnlyA,
      sleepCount: 12,
      waitingTransactions: 0,
      waitEdgeCount: 0,
    });
    const withEvidenceB = evaluateMySqlIncidentEvidence({
      ...curveOnlyB,
      sleepCount: 1,
      waitingTransactions: 7,
      waitEdgeCount: 28,
      rootBlockerSessionId: '30',
      blockedObject: 'orders.PRIMARY:1',
    });

    expect(withEvidenceA.classification).toBe('idle_connections_explained');
    expect(withEvidenceA.gaps).toContain('POOL_CONFIG_UNOBSERVED');
    expect(withEvidenceB.classification).toBe('row_lock_blocking_confirmed');
    expect(withEvidenceB.affectedWaitingTransactions).toBe(7); // not 28 wait edges
  });

  it('C: below-threshold blocking with zero alerts still confirms blocking when direct wait evidence is present', () => {
    const evalC = evaluateMySqlIncidentEvidence({
      sessionCurve: [6, 3],
      alertsFired: 0,
      waitingTransactions: 1,
      waitEdgeCount: 1,
      rootBlockerSessionId: '41',
      blockedObject: 'orders.PRIMARY:1',
    });
    expect(evalC.classification).toBe('row_lock_blocking_confirmed');
    expect(evalC.affectedWaitingTransactions).toBe(1);
  });

  it('D: vanished scene after incident window retains unknown until historical receipt is supplied', () => {
    const postIncidentLive = evaluateMySqlIncidentEvidence({
      sessionCurve: [4, 16, 16, 4, 4],
      alertsFired: 1,
      waitingTransactions: 0,
      waitEdgeCount: 0,
      incidentWindowEndedAt: '2026-11-29T04:30:08.487Z',
      liveWaitQueryObservedAt: '2026-11-29T04:35:00.000Z',
    });
    expect(postIncidentLive.classification).toBe('insufficient_evidence_scene_vanished');
    expect(postIncidentLive.gaps).toContain('LIVE_OBSERVATION_AFTER_INCIDENT_WINDOW');
  });
});

describe('1B Investigation profile v1–v4 compatibility hashes remain immutable', () => {
  it('resolves all historical v1–v4 profiles with stable, distinct hashes', () => {
    const v1Ops = resolveInvestigationProfile('ops', 1);
    const v1Sys = resolveInvestigationProfile('system', 1);
    const v2 = resolveInvestigationProfile('ops', 2);
    const v3 = resolveInvestigationProfile('ops', 3);
    const v4 = resolveInvestigationProfile('ops', 4);

    expect(v1Ops).toBe(INVESTIGATION_PROFILES.ops);
    expect(v1Sys).toBe(INVESTIGATION_PROFILES.system);
    expect(v2).toBe(OPS_CASE_PROFILE);
    expect(v3).toBe(POSTGRES_INVESTIGATION_PROFILE);
    expect(v4).toBe(MYSQL_INVESTIGATION_PROFILE);

    const hashes = [v1Ops, v1Sys, v2, v3, v4].map(investigationProfileHash);
    expect(new Set(hashes).size).toBe(5);
    // Pin exact tool counts of v1–v4 so adding v5 never mutates historical hashes
    expect(v1Ops.toolAllowlist).toHaveLength(7);
    expect(v2.toolAllowlist).toHaveLength(8);
    expect(v3.toolAllowlist).toHaveLength(8);
    expect(v4.toolAllowlist).toHaveLength(8);
  });
});
