import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../../auth/actor-context.js';
import { hertzBeatTemplateService } from '../../../monitoring/hertzbeat/template-service.js';
import {
  applyHertzBeatTemplateTool,
  getHertzBeatTemplateTool,
  previewHertzBeatTemplateChangeTool,
  rollbackHertzBeatTemplateTool,
} from './hertzbeat_template_tools.js';

const adminActor: ActorContext = {
  userId: 7,
  username: 'ops-admin',
  roles: ['admin'],
  permissions: ['*'],
  instanceScopes: {},
  sessionVersion: 1,
  requestId: 'hb-tpl-tools',
};

describe('HertzBeat template Agent tools (Phase 4)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('enforces zero-credential guard and rejects invalid app/hash/snapshot inputs before service access', async () => {
    const getSpy = vi.spyOn(hertzBeatTemplateService, 'getTemplate');
    const applySpy = vi.spyOn(hertzBeatTemplateService, 'applyTemplate');
    const rollbackSpy = vi.spyOn(hertzBeatTemplateService, 'rollbackTemplate');

    expect(await getHertzBeatTemplateTool.handler({ app: 'mysql', password: 'bad' }, { actor: adminActor }))
      .toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });
    expect(await getHertzBeatTemplateTool.handler({ app: '../etc/passwd' }, { actor: adminActor }))
      .toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
    expect(await applyHertzBeatTemplateTool.handler({ app: 'mysql', yaml: 'app: mysql', expected_yaml_hash: 'short' }, { actor: adminActor }))
      .toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
    expect(await rollbackHertzBeatTemplateTool.handler({ app: 'mysql', snapshot_id: '../bad' }, { actor: adminActor }))
      .toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });

    expect(getSpy).not.toHaveBeenCalled();
    expect(applySpy).not.toHaveBeenCalled();
    expect(rollbackSpy).not.toHaveBeenCalled();
  });

  it('delegates get / preview / apply / rollback cleanly and rejects service actors', async () => {
    vi.spyOn(hertzBeatTemplateService, 'getTemplate').mockResolvedValueOnce({
      app: 'mysql',
      yamlHash: 'a'.repeat(64),
      totalLines: 120,
      totalBytes: 4096,
      contractValid: true,
      contractErrors: [],
      metricGroups: [{ name: 'basic', priority: 0, visible: true, protocol: 'jdbc', fieldCount: 3 }],
      recentSnapshots: [],
    });
    expect(await getHertzBeatTemplateTool.handler({ app: 'mysql' }, { actor: adminActor }))
      .toMatchObject({ success: true, status: 'success', details: { app: 'mysql', metricGroupCount: 1 } });

    vi.spyOn(hertzBeatTemplateService, 'previewTemplateChange').mockResolvedValueOnce({
      app: 'mysql',
      valid: false,
      errors: ['TIER1_DB_INTERNAL_GROUP_MISSING:database_size'],
      warnings: [],
      currentHash: 'a'.repeat(64),
      proposedHash: 'b'.repeat(64),
      affectedMonitorCount: 3,
      diff: { changed: true, addedLines: 1, removedLines: 5, preview: '-1: ...', truncated: false },
      metricGroupsCount: 4,
    });
    expect(await previewHertzBeatTemplateChangeTool.handler({ app: 'mysql', yaml: 'app: mysql' }, { actor: adminActor }))
      .toMatchObject({ success: false, errorCode: 'TEMPLATE_CONTRACT_VIOLATION' });

    vi.spyOn(hertzBeatTemplateService, 'applyTemplate').mockResolvedValueOnce({
      applied: true,
      app: 'mysql',
      snapshotId: 'mysql-1700000000000-abcd1234',
      previousHash: 'a'.repeat(64),
      newHash: 'b'.repeat(64),
      affectedMonitorCount: 3,
      cacheCleared: true,
    });
    expect(await applyHertzBeatTemplateTool.handler(
      { app: 'mysql', yaml: 'app: mysql', expected_yaml_hash: 'b'.repeat(64) },
      { actor: adminActor },
    )).toMatchObject({ success: true, data: { applied: true, snapshotId: 'mysql-1700000000000-abcd1234' } });

    vi.spyOn(hertzBeatTemplateService, 'rollbackTemplate').mockResolvedValueOnce({
      rolledBack: true,
      app: 'mysql',
      restoredSnapshotId: 'mysql-1700000000000-abcd1234',
      restoredHash: 'a'.repeat(64),
      preRollbackSnapshotId: 'mysql-1700000000001-ef567890',
      cacheCleared: true,
    });
    expect(await rollbackHertzBeatTemplateTool.handler(
      { app: 'mysql', snapshot_id: 'mysql-1700000000000-abcd1234' },
      { actor: adminActor },
    )).toMatchObject({ success: true, data: { rolledBack: true } });

    expect(await applyHertzBeatTemplateTool.handler(
      { app: 'mysql', yaml: 'app: mysql', expected_yaml_hash: 'b'.repeat(64) },
      { actor: { ...adminActor, principalKind: 'service' } },
    )).toMatchObject({ success: false, errorCode: 'SERVICE_ACTOR_DENIED' });

    expect(await getHertzBeatTemplateTool.handler(
      { app: 'mysql', credential_ref: 'ref-not-allowed' },
      { actor: adminActor },
    )).toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });

    expect(await applyHertzBeatTemplateTool.handler(
      { app: 'mysql', yaml: 'app: mysql', expected_yaml_hash: 'b'.repeat(64) },
      { actor: { ...adminActor, resourceBoundary: { instanceIds: [1], serverIds: [], networkDeviceIds: [] } } },
    )).toMatchObject({ success: false, errorCode: 'RESOURCE_BOUNDARY_DENIED' });
  });

  it('supports incremental edits for preview and apply while rejecting ambiguous or malformed inputs', async () => {
    const previewEditsSpy = vi.spyOn(hertzBeatTemplateService, 'previewTemplateEdits').mockResolvedValueOnce({
      app: 'mysql',
      valid: true,
      errors: [],
      warnings: [],
      currentHash: 'a'.repeat(64),
      proposedHash: 'c'.repeat(64),
      affectedMonitorCount: 2,
      diff: { changed: true, addedLines: 1, removedLines: 0, preview: '+1: # slide-preview-check', truncated: false },
      metricGroupsCount: 11,
    });
    expect(await previewHertzBeatTemplateChangeTool.handler(
      { app: 'mysql', edits: [{ target: 'app: mysql', replacement: '# slide-preview-check\napp: mysql' }], expected_current_hash: 'a'.repeat(64) },
      { actor: adminActor },
    )).toMatchObject({ success: true, status: 'success', details: { proposedHash: 'c'.repeat(64), affectedMonitorCount: 2 } });
    expect(previewEditsSpy).toHaveBeenCalledWith('mysql', [{ target: 'app: mysql', replacement: '# slide-preview-check\napp: mysql' }], 'a'.repeat(64));

    const previewYamlSpy = vi.spyOn(hertzBeatTemplateService, 'previewTemplateChange').mockResolvedValueOnce({
      app: 'mysql',
      valid: true,
      errors: [],
      warnings: [],
      currentHash: 'a'.repeat(64),
      proposedHash: 'd'.repeat(64),
      affectedMonitorCount: 2,
      diff: { changed: true, addedLines: 1, removedLines: 0, preview: '+1: # comment', truncated: false },
      metricGroupsCount: 11,
    });
    expect(await previewHertzBeatTemplateChangeTool.handler(
      { app: 'mysql', yaml: 'app: mysql', expected_current_hash: 'a'.repeat(64) },
      { actor: adminActor },
    )).toMatchObject({ success: true, details: { proposedHash: 'd'.repeat(64) } });
    expect(previewYamlSpy).toHaveBeenCalledWith('mysql', 'app: mysql', 'a'.repeat(64));

    // Reject missing both or providing both yaml and edits
    expect(await previewHertzBeatTemplateChangeTool.handler({ app: 'mysql' }, { actor: adminActor }))
      .toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
    expect(await previewHertzBeatTemplateChangeTool.handler(
      { app: 'mysql', yaml: 'app: mysql', edits: [{ target: 'a', replacement: 'b' }] },
      { actor: adminActor },
    )).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
    expect(await applyHertzBeatTemplateTool.handler(
      { app: 'mysql', edits: [{ target: 'a', replacement: 'b', extra: 1 }], expected_yaml_hash: 'c'.repeat(64) },
      { actor: adminActor },
    )).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
  });
});
