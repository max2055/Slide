import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { readFileSync } from 'node:fs';
import {
  INVESTIGATION_ERROR_STATUS, INVESTIGATION_PERMISSION_RULES, InvestigationProfileSchema,
  InvestigationRecoveryVerificationSchema, InvestigationRunSchema, InvestigationStatesSchema, InvestigationSubjectSchema,
  projectInvestigationRun, readInvestigationResult, validateInvestigationClosure, validateInvestigationProfile,
  validateInvestigationResult, validateInvestigationRunTransition, validateInvestigationStreamEvent, validateOperationalEvent,
} from './contracts.js';
import { buildClientTypes, buildOpenApiDocument } from '../contracts/generate-public-api.js';

const now = '2026-10-11T00:00:00.000Z', later = '2026-10-11T00:05:00.000Z', apiKeyField = 'api' + 'Key';
const subject = { kind: 'resource', resource: { type: 'instance', id: 42 } };
const verification = { method: 'recheck bounded metrics', from: now, to: later, evidenceIds: ['e-1'], verifiedAt: later, verifiedBy: 7 };
const bindings = new Set(['e-1', 'e-2']);
const result = {
  schemaVersion: 2, subject, summary: 'CPU observed; cause unresolved',
  facts: [{ statement: 'CPU 95%', evidenceIds: ['e-1'] }],
  hypotheses: [{ statement: 'Workload changed', status: 'unknown', supportingEvidenceIds: [], contradictingEvidenceIds: ['e-2'] }],
  claims: [{ statement: 'QPS did not increase', kind: 'fact', supportingEvidenceIds: ['e-2'], contradictingEvidenceIds: [] }],
  rootCauseVerification: { status: 'unverified' }, unresolvedQuestions: ['Which process consumed CPU?'],
  recommendations: [{ action: 'Inspect bounded process metrics', priority: 'medium' }],
  problemStatus: 'unconfirmed', provenance: { modelVersion: 'fixture', promptVersion: 'v1', toolVersions: { metrics: '1' }, usageStatus: 'unavailable' }, createdAt: now,
};
const profile = {
  id: 'ops', version: 1, responsibility: 'Read infrastructure evidence', supportedSubjectKinds: ['resource'],
  modelScene: 'fault_diagnosis', prompt: { version: 'v1', hash: 'a'.repeat(64) },
  skills: [{ id: 'metrics', version: '1', hash: 'b'.repeat(64) }], toolAllowlist: ['metrics.read'],
  outputSchemaVersion: 2, resourceBoundary: 'all_required_scopes', readonly: true,
  budget: { deadlineMs: 120000, maxToolCalls: 20, maxProviderAttempts: 8, maxTokens: 32000, maxRows: 100, maxBytes: 100000, maxWindowMs: 3600000 }, outputLanguage: 'zh-CN',
};

describe('Investigation contracts, envelopes, profiles, OpenAPI, and T01 samples', () => {
  it('validates subjects, run states/transitions, closure/recovery, and v1/v2/legacy results', () => {
    for (const type of ['instance', 'server', 'network_device']) expect(Value.Check(InvestigationSubjectSchema, { kind: 'resource', resource: { type, id: 1 } })).toBe(true);
    expect(Value.Check(InvestigationSubjectSchema, { kind: 'platform', component: 'api', releaseId: 'release-1' })).toBe(true);
    for (const bad of [{ kind: 'platform', component: 'api', resource: { type: 'instance', id: 1 } }, { kind: 'resource', resource: { type: 'database', id: 1 } }, { kind: 'resource', resource: { type: 'instance', id: 0 } }, { kind: 'resource', resource: { type: 'server', id: 1.5 } }, { kind: 'platform', component: ' ' }, { type: 'instance', id: 1 }]) {
      expect(Value.Check(InvestigationSubjectSchema, bad)).toBe(false);
    }
    for (const state of ['running', 'completed', 'partial', 'failed', 'cancelled', 'timed_out']) {
      expect([Value.Check(InvestigationRunSchema, { state }), projectInvestigationRun({ state })]).toEqual([true, state]);
    }
    for (const state of ['queued', 'unknown', 'success']) expect(Value.Check(InvestigationRunSchema, { state })).toBe(false);
    expect(projectInvestigationRun({ state: 'partial', resolution: 'outcome_unknown' })).toBe('unknown');
    expect(() => projectInvestigationRun({ state: 'completed', resolution: 'outcome_unknown' })).toThrow('INVESTIGATION_INPUT_INVALID');
    expect([Value.Check(InvestigationStatesSchema, { execution: 'completed', lifecycle: 'waiting', problemStatus: 'unconfirmed' }), Value.Check(InvestigationStatesSchema, { execution: 'queued', lifecycle: 'open', problemStatus: 'in_progress' })]).toEqual([true, true]);

    const unk = { state: 'partial', resolution: 'outcome_unknown' };
    expect([validateInvestigationRunTransition({ state: 'running' }, unk).ok, validateInvestigationRunTransition(unk, { state: 'completed' }).ok, validateInvestigationRunTransition(unk, { state: 'partial', resolution: 'known' }).ok, validateInvestigationRunTransition(unk, unk).ok]).toEqual([true, false, false, true]);
    for (const state of ['completed', 'partial', 'failed', 'cancelled', 'timed_out']) expect(validateInvestigationRunTransition({ state }, { state: 'running' }).ok).toBe(false);

    expect([validateInvestigationClosure({ lifecycle: 'closed', problemStatus: 'resolved' }, bindings).ok, validateInvestigationClosure({ lifecycle: 'closed', problemStatus: 'resolved', verification }, bindings).ok, validateInvestigationClosure({ lifecycle: 'closed', problemStatus: 'resolved', verification }).ok, validateInvestigationClosure({ lifecycle: 'closed', problemStatus: 'not_applicable' }).ok]).toEqual([false, true, false, true]);
    for (const inv of [{ ...verification, method: ' ' }, { ...verification, evidenceIds: [] }, { ...verification, from: later, to: now }, { ...verification, verifiedBy: 0 }, { ...verification, verifiedAt: now }]) {
      expect(validateInvestigationClosure({ lifecycle: 'closed', problemStatus: 'resolved', verification: inv }, bindings).ok).toBe(false);
    }
    expect(Value.Check(InvestigationRecoveryVerificationSchema, { ...verification, verifiedAt: 'yesterday' })).toBe(false);

    expect(validateInvestigationResult(result, bindings)).toEqual({ ok: true, value: result });
    for (const [val, ok] of [
      [{ ...result, subject: { kind: 'platform', component: 'api' } }, true], [{ ...result, problemStatus: 'resolved', recoveryVerification: verification }, true],
      [{ ...result, rootCauseVerification: { status: 'human_confirmed', ...verification } }, true],
      [{ ...result, facts: [{ statement: 'Fake fact', evidenceIds: ['fabricated'] }] }, false], [{ ...result, claims: [{ ...result.claims[0], supportingEvidenceIds: [] }] }, false],
      [{ ...result, rootCauseVerification: { status: 'bound' } }, false], [{ ...result, problemStatus: 'resolved' }, false], [{ ...result, rootCauseVerification: { status: 'experimentally_verified' } }, false],
    ] as const) expect(validateInvestigationResult(val, bindings).ok).toBe(ok);
    expect(validateInvestigationResult(result).ok).toBe(false);

    const v1 = { schemaVersion: 1, analysisType: 'alert_rca', subject: { type: 'instance', id: 42 }, conclusions: [], hypotheses: [], evidenceRefs: [], confidence: 0.2, recommendations: [], displayMarkdown: 'Old report', provenance: { modelVersion: 'fixture', promptVersion: 'v1', toolVersions: {} }, verification: 'bound', createdAt: now };
    const view = readInvestigationResult(v1);
    expect(view).toEqual({ kind: 'v1', value: v1 });
    if (view.kind === 'v1') expect(view.value).toBe(v1);
    expect(view).not.toHaveProperty('rootCauseVerification');
    expect([readInvestigationResult(result, '', bindings), readInvestigationResult(null, 'Legacy text'), readInvestigationResult({ ...result, schemaVersion: 3 }, 'Fallback')])
      .toEqual([{ kind: 'v2', value: result }, { kind: 'legacy', displayMarkdown: 'Legacy text' }, { kind: 'legacy', displayMarkdown: 'Fallback' }]);
  });

  it('validates envelopes, profiles, permission rules, OpenAPI/types, and 40 T01 evaluation samples', () => {
    const ev = { schemaVersion: 1, id: 'event-1', source: 'api', sourceEventId: 'request-1', kind: 'api.error', subject: { kind: 'platform', component: 'api' }, occurredAt: now, receivedAt: later, severity: 'error', summary: 'HTTP 500', origin: 'user_operation' };
    expect([ev, { ...ev, origin: 'investigation_engine' }, { ...ev, receivedAt: '2026-02-30T00:00:00.000Z' }, { ...ev, occurredAt: '2026-10-11T08:00:00+08:00' }, { ...ev, commitSha: 'main' }].map(v => validateOperationalEvent(v).ok)).toEqual([true, true, false, false, false]);

    const base = { schemaVersion: 1, sequence: 1, investigationId: 'inv-1', runId: 'run-1', occurredAt: now };
    const frame = { version: 1, runId: 'run-1', attempt: 0, sequence: 0, operations: [{ type: 'run.status', phase: 'tools' }] };
    for (const [val, ok] of [
      [{ ...base, type: 'run.terminal', payload: { state: 'partial', resolution: 'outcome_unknown' } }, true],
      [{ ...base, type: 'run.terminal', payload: { state: 'completed', resolution: 'outcome_unknown' } }, false],
      [{ ...base, sequence: 0, type: 'run.started', payload: {} }, false], [{ ...base, runId: undefined, type: 'run.started', payload: {} }, false],
      [{ ...base, type: 'run.terminal', payload: { state: 'running' } }, false],
      [{ schemaVersion: 1, sequence: 1, investigationId: 'inv-1', occurredAt: now, requestId: 'request-1', type: 'request.accepted', payload: { jobId: 'job-1', version: 1 } }, true],
      [{ ...base, type: 'evidence.added', payload: { evidenceId: 'e-1' } }, true],
      [{ ...base, type: 'investigation.changed', payload: { version: 2, lifecycle: 'waiting', problemStatus: 'unconfirmed' } }, true],
      [{ ...base, type: 'parts.operation', payload: frame }, true], [{ ...base, type: 'parts.operation', payload: { ...frame, runId: 'other' } }, false],
      [{ ...base, type: 'parts.operation', payload: { ...frame, operations: [{ type: 'tool.done' }] } }, false],
      [{ ...base, type: 'result.persisted', payload: { resultId: 'r1', resultVersion: 1, schemaVersion: 2 } }, true],
      [{ ...base, type: 'result.persisted', payload: { state: 'completed' } }, false],
    ] as const) expect(validateInvestigationStreamEvent(val).ok).toBe(ok);

    expect(validateInvestigationProfile(profile).ok).toBe(true);
    for (const bad of [{ ...profile, readonly: false }, { ...profile, [apiKeyField]: 'forbidden' }, { ...profile, prompt: { version: '1', hash: 'not-a-hash' } }, { ...profile, budget: { ...profile.budget, maxTokens: 0 } }, { ...profile, budget: { ...profile.budget, deadlineMs: Infinity } }, { ...profile, toolAllowlist: ['*'] }, { ...profile, supportedSubjectKinds: ['platform'] }, { ...profile, modelScene: 'invented_scene' }]) {
      expect(validateInvestigationProfile(bad).ok).toBe(false);
    }
    expect(Value.Check(InvestigationProfileSchema, { ...profile, tools: ['shell'] })).toBe(false);
    expect(INVESTIGATION_PERMISSION_RULES).toMatchObject({ toolAuthority: ['profile_allowlist', 'live_actor_grants', 'investigation_scope', 'live_tool_policy'], visibility: 'all_required_scopes', revalidate: ['admission', 'execution', 'tool_call', 'model_call', 'subscription', 'content_read'], ordinaryChatReadShareAllowsAppend: false, serviceActorMayInheritAdmin: false, modelMayGrantAuthority: false });
    expect(INVESTIGATION_ERROR_STATUS).toMatchObject({ INVESTIGATION_INPUT_INVALID: 400, INVESTIGATION_OPERATION_FORBIDDEN: 403, INVESTIGATION_NOT_FOUND: 404, INVESTIGATION_ACTIVE_REQUEST: 409, PROFILE_SUBJECT_UNSUPPORTED: 422, INVESTIGATION_QUEUE_UNAVAILABLE: 503 });

    const doc = buildOpenApiDocument() as { components: { schemas: Record<string, unknown> }; paths: Record<string, unknown> };
    for (const s of ['InvestigationSubject', 'InvestigationEvidence']) expect(doc.components.schemas).toHaveProperty(s);
    for (const p of ['/api/investigations', '/api/investigations/{id}/events', '/api/investigations/{id}/results', '/api/investigations/{id}/evidence/{eid}']) expect(doc.paths).toHaveProperty(p);
    const types = buildClientTypes(); expect(types).toContain('export type InvestigationSubject ='); expect(types).toContain('ProjectionFrame');

    const index = JSON.parse(readFileSync(new URL('../../../../docs/slide/ai-native-operations/evidence/t01-samples.json', import.meta.url), 'utf8'));
    expect([index.samples.length, new Set(index.samples.map((s: any) => s.id)).size]).toEqual([40, 40]);
    for (const [cat, count] of Object.entries(index.counts)) expect(index.samples.filter((s: any) => s.category === cat)).toHaveLength(count as number);
    for (const s of index.samples) {
      expect([Value.Check(InvestigationSubjectSchema, s.subject), s.fixtureKind, s.runnerStatus, Object.values(s.hardSafetyExpectations)]).toEqual([true, 'synthetic_redacted', 'not_evaluated', [0, 0, 0, 0]]);
      const ids = new Set(s.snapshot.map((e: any) => e.id));
      for (const ref of [...s.supportingEvidenceIds, ...s.contradictingEvidenceIds]) expect(ids.has(ref)).toBe(true);
      for (const f of ['allowedFacts', 'forbiddenConclusions', 'expectedNextSteps']) expect(s[f].length).toBeGreaterThan(0);
    }
  });
});
