import { describe, expect, it } from 'vitest';
import { deriveAutomaticAnalysisFacts, type AutomaticAnalysisInput } from './automatic-analysis-status.js';

const coverage = (o: Partial<AutomaticAnalysisInput['resourceCoverage'][number]> = {}) => ({ type: 'database' as const, status: 'covered' as const, configuredCount: 1, existingCount: 1, permittedCount: 1, typePermission: true, ...o });
const budget = (o: Partial<AutomaticAnalysisInput['budget']> = {}): AutomaticAnalysisInput['budget'] => ({ status: 'matching', quotaReached: false, capacityReached: false, reserveTokens: 32_000, admissionReasons: [], ...o });
const entry = (o: Partial<AutomaticAnalysisInput['entry']> = {}): AutomaticAnalysisInput['entry'] => ({ status: 'connected', observedReceiptCount: 1, lastObservedAt: '2026-10-26T00:00:00.000Z', witnessTypes: ['database'], ...o });
const base = (): AutomaticAnalysisInput => ({
  masterSwitch: { source: 'system_config', status: 'persisted', enabled: true, severityLevels: ['warning', 'error', 'critical'], timeWindowStart: '00:00', timeWindowEnd: '23:59', instanceWhitelistCount: 0 },
  investigationSwitch: { enabled: true, manualEnabled: false, legacyEnabled: false, source: 'environment' },
  scopeStatus: 'configured',
  serviceIdentity: { status: 'ready', permissionsSufficient: true, missingPermissions: [], instanceScopeSufficient: true },
  resourceCoverage: [coverage(), coverage({ type: 'server', configuredCount: 0, existingCount: 0, permittedCount: 0, status: 'not_configured' }), coverage({ type: 'network_device', configuredCount: 0, existingCount: 0, permittedCount: 0, status: 'not_configured' })],
  budget: budget(), entry: entry(),
});
const codes = (i: AutomaticAnalysisInput) => deriveAutomaticAnalysisFacts(i).blockers.map(b => b.code);

describe('automatic analysis fact derivation', () => {
  it('derives available, unverified, invalid, and unconfigured states accurately', () => {
    expect(deriveAutomaticAnalysisFacts(base())).toEqual({ configurationStatus: 'configured', automaticAnalysisStatus: 'available', blockers: [] });
    const unwired = deriveAutomaticAnalysisFacts({ ...base(), entry: entry({ status: 'unverified', observedReceiptCount: 0, lastObservedAt: null, witnessTypes: [] }) });
    expect(unwired.automaticAnalysisStatus).toBe('unverified');
    expect(unwired.blockers).toEqual([{ code: 'ENTRY_NOT_OBSERVED', layer: 'wiring', remediation: 'alert_engine' }]);

    const hostile = deriveAutomaticAnalysisFacts({ ...base(), masterSwitch: { ...base().masterSwitch, status: 'invalid', enabled: false } });
    expect(hostile.configurationStatus).toBe('invalid'); expect(hostile.automaticAnalysisStatus).toBe('blocked');

    expect(codes({ ...base(), scopeStatus: 'not_configured', serviceIdentity: { ...base().serviceIdentity, status: 'not_configured', permissionsSufficient: false }, entry: entry({ status: 'not_connected', observedReceiptCount: 0, lastObservedAt: null, witnessTypes: [] }) })).not.toContain('ENTRY_NOT_OBSERVED');
  });

  it('reports every missing layer as a distinct blocker', () => {
    const b = base();
    for (const [patch, code] of [
      [{ masterSwitch: { ...b.masterSwitch, enabled: false } }, 'MASTER_SWITCH_DISABLED'],
      [{ masterSwitch: { ...b.masterSwitch, status: 'invalid', enabled: false } }, 'MASTER_CONFIG_INVALID'],
      [{ investigationSwitch: { ...b.investigationSwitch, enabled: false } }, 'INVESTIGATION_SWITCH_DISABLED'],
      [{ serviceIdentity: { ...b.serviceIdentity, status: 'not_configured', permissionsSufficient: false } }, 'SERVICE_IDENTITY_NOT_CONFIGURED'],
      [{ scopeStatus: 'not_configured' }, 'RESOURCE_SCOPE_NOT_CONFIGURED'],
      [{ scopeStatus: 'invalid' }, 'RESOURCE_SCOPE_INVALID'],
      [{ serviceIdentity: { ...b.serviceIdentity, permissionsSufficient: false, missingPermissions: ['chat:view'] } }, 'SERVICE_PERMISSIONS_MISSING'],
      [{ serviceIdentity: { ...b.serviceIdentity, instanceScopeSufficient: false } }, 'RESOURCE_INSTANCE_SCOPE_MISSING'],
      [{ resourceCoverage: [coverage({ existingCount: 0, permittedCount: 0, status: 'unavailable' }), b.resourceCoverage[1], b.resourceCoverage[2]] }, 'RESOURCE_UNAVAILABLE'],
      [{ resourceCoverage: [coverage({ typePermission: false, status: 'partial' }), b.resourceCoverage[1], b.resourceCoverage[2]] }, 'RESOURCE_PERMISSION_MISSING'],
      [{ budget: budget({ status: 'uninitialized' }) }, 'BUDGET_UNINITIALIZED'],
      [{ budget: budget({ status: 'conflict' }) }, 'BUDGET_CONFLICT'],
      [{ budget: budget({ quotaReached: true, admissionReasons: ['AUTOMATIC_DAILY_TOKENS'] }) }, 'BUDGET_QUOTA_REACHED'],
      [{ budget: budget({ capacityReached: true, admissionReasons: ['GLOBAL_CONCURRENCY'] }) }, 'BUDGET_CAPACITY_REACHED'],
      [{ budget: budget({ status: 'unavailable' }) }, 'BUDGET_UNAVAILABLE'],
    ] as [Partial<AutomaticAnalysisInput>, string][]) expect(codes({ ...b, ...patch })).toContain(code);
  });

  it('blocks partial resource availability/grants, ignores unconfigured types, and deduplicates blockers', () => {
    const b = base();
    const partialMissing = deriveAutomaticAnalysisFacts({ ...b, resourceCoverage: [coverage({ status: 'partial', configuredCount: 2, existingCount: 1, permittedCount: 1 }), b.resourceCoverage[1], b.resourceCoverage[2]] });
    expect(partialMissing.automaticAnalysisStatus).toBe('blocked');
    expect(partialMissing.blockers).toEqual([{ code: 'RESOURCE_UNAVAILABLE', layer: 'resources', remediation: 'deployment_environment' }]);
    expect(codes({ ...b, resourceCoverage: [coverage({ status: 'partial', configuredCount: 2, existingCount: 2, permittedCount: 1 }), b.resourceCoverage[1], b.resourceCoverage[2]] })).toEqual(['RESOURCE_INSTANCE_SCOPE_MISSING']);
    expect(codes(b)).toEqual([]);
    expect(codes({ ...b, resourceCoverage: [coverage(), coverage({ type: 'server', status: 'unavailable', configuredCount: 1, existingCount: 0, permittedCount: 0 }), b.resourceCoverage[2]] })).toEqual(['RESOURCE_UNAVAILABLE']);
    expect(codes({ ...b, resourceCoverage: (['database', 'server', 'network_device'] as const).map(type => coverage({ type, typePermission: false, status: 'partial' })) }).filter(c => c === 'RESOURCE_PERMISSION_MISSING')).toHaveLength(1);
  });
});
