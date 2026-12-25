import { safeSourceErrorCode } from './source-error-codes.js';
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { dbConnection, encryptData, decryptData } from '../db-connection.js';
import type { ActorContext } from '../auth/actor-context.js';
import { auditLogManager } from '../audit/audit-log.js';
import { assertRepositoryPath } from './source-repository-path.js';
import { GitSourceConnector } from './git-source-connector.js';
import { SourceSnapshotService, describeSourceFiles, type SourceManifest } from './source-snapshot-service.js';
import { sourceOrigin, sourceRef } from './source-policy.js';
import { readDeploymentBinding } from './deployment-binding.js';
import { FixedWindowRateLimiter } from '../security/agent-runtime-limits.js';

const ConfigSchema = Type.Object({
  provider: Type.Optional(Type.Union([Type.Literal('gitlab'), Type.Literal('github')])),
  baseUrl: Type.String({ maxLength: 512 }), repositoryPath: Type.String({ minLength: 1, maxLength: 256 }),
  gitUsername: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_.@+-]+$', minLength: 1, maxLength: 128 })),
  ref: Type.Optional(Type.String({ maxLength: 256 })),
  allowedPaths: Type.Array(Type.String({ pattern: '^[A-Za-z0-9_/-]+/$', maxLength: 256 }), { maxItems: 32, uniqueItems: true }),
  allowModelContent: Type.Boolean(),
  httpProxy: Type.Optional(Type.String({ maxLength: 512 })), httpsProxy: Type.Optional(Type.String({ maxLength: 512 })), allProxy: Type.Optional(Type.String({ maxLength: 512 })),
}, { additionalProperties: false });
export type SourceConfig = Static<typeof ConfigSchema>;

function publicSourceConfig(config: SourceConfig): SourceConfig {
  const safe = { ...config };
  for (const key of ['httpProxy', 'httpsProxy', 'allProxy'] as const) if (safe[key]) {
    const url = new URL(safe[key]); url.username = ''; url.password = ''; safe[key] = url.toString();
  }
  return safe;
}
interface Executor { execute(sql: string, values?: string[]): Promise<any>; }
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
interface SnapshotReference { releaseId: string; commitSha: string; treeDigest: string; }

export const requireSourceAdmin = (actor: ActorContext) => { if (!actor?.permissions?.some(v => v === '*' || v === 'admin:*')) throw new Error('SOURCE_ADMIN_REQUIRED'); };
export const requireSourceReader = (actor: ActorContext) => { if (!actor?.permissions?.some(v => ['*', 'admin:*', 'config:*', 'config:view'].includes(v))) throw new Error('SOURCE_READ_FORBIDDEN'); };

export class SourceManagementService {
  private syncing = false;
  private readsInFlight = 0;
  private readonly readBudget = new FixedWindowRateLimiter(30, 60_000);
  constructor(
    private readonly pool: () => Executor | null = () => dbConnection.getPool(),
    private readonly allowedOrigins = `${process.env.SLIDE_GITLAB_ORIGINS ?? ''},${process.env.SLIDE_GITHUB_ORIGINS ?? 'https://github.com'}`.split(',').map(v => v.trim()).filter(Boolean),
  ) {}

  private executor(): Executor {
    const executor = this.pool();
    if (!executor) throw new Error('SOURCE_STORAGE_UNAVAILABLE');
    return { execute: async (sql, values) => { try { return await executor.execute(sql, values); } catch { throw new Error('SOURCE_STORAGE_UNAVAILABLE'); } } };
  }

  private validate(input: unknown): SourceConfig {
    if (!Value.Check(ConfigSchema, input)) throw new Error('SOURCE_CONFIG_INVALID');
    const url = sourceOrigin(input.baseUrl, this.allowedOrigins);
    sourceRef(input.ref);
    assertRepositoryPath(input.repositoryPath, input.provider ?? 'gitlab');
    if (input.allowedPaths.some(p => p.split('/').slice(0, -1).some(part => !part || part === '..'))) throw new Error('SOURCE_CONFIG_INVALID');
    for (const key of ['httpProxy', 'httpsProxy', 'allProxy'] as const) if (input[key]) {
      try { if (!/^https?:\/\/[^\s]+$/.test(input[key])) throw new Error(); new URL(input[key]); } catch { throw new Error('SOURCE_CONFIG_INVALID'); }
    }
    return { ...input, provider: input.provider ?? 'gitlab', baseUrl: url.origin };
  }

  async load(actor: ActorContext): Promise<SourceConfig | null> {
    requireSourceReader(actor);
    const [rows] = await this.executor().execute('SELECT config_value FROM system_config WHERE config_key = ?', ['source.gitlab']);
    if (!rows.length) return null;
    try {
      const stored = JSON.parse(rows[0].config_value);
      if (!stored.repositoryPath && stored.projectId) {
        if (/^\d+$/.test(stored.projectId)) throw new Error('SOURCE_REPOSITORY_PATH_REQUIRED');
        stored.repositoryPath = stored.projectId; delete stored.projectId;
      }
      const config = this.validate(stored);
      return actor.permissions.some(v => v === '*' || v === 'admin:*') ? config : publicSourceConfig(config);
    } catch (error) {
      if (error instanceof Error && error.message === 'SOURCE_REPOSITORY_PATH_REQUIRED') throw error;
      throw new Error('SOURCE_CONFIG_INVALID');
    }
  }

  async save(actor: ActorContext, input: unknown) {
    requireSourceAdmin(actor);
    if (this.syncing) throw new Error('SOURCE_SYNC_BUSY');
    const config = this.validate(input);
    await this.executor().execute('REPLACE INTO system_config (config_key, config_value) VALUES (?, ?)', ['source.gitlab', JSON.stringify(config)]);
    await auditLogManager.logConfigChange({ userId: String(actor.userId), username: actor.username, configKey: 'source.gitlab', newValue: publicSourceConfig(config) });
    return config;
  }

  private credentialIdentity(c: SourceConfig) { return hash({ provider: c.provider ?? 'gitlab', origin: c.baseUrl, repositoryPath: c.repositoryPath, gitUsername: c.gitUsername ?? '' }); }
  private checkIdentity(c: SourceConfig, expected?: string) { if (expected !== undefined && expected !== this.credentialIdentity(c)) throw new Error('SOURCE_CONFIG_CHANGED'); }
  private snapshots() { return new SourceSnapshotService(resolve(process.env.SLIDE_SOURCE_ROOT ?? './data/source-snapshots'), process.env.SLIDE_SOURCE_SIGNING_KEY ?? ''); }
  private repository(c: SourceConfig) { return { origin: c.baseUrl, provider: c.provider ?? 'gitlab', ref: sourceRef(c.ref), allowedPaths: [...c.allowedPaths].sort() }; }
  private snapshotKey(c: SourceConfig) { return 'source.snapshot.' + hash({ ...this.repository(c), projectId: c.repositoryPath }); }

  private async savedCredential() {
    const [rows] = await this.executor().execute('SELECT config_value FROM system_config WHERE config_key = ?', ['source.sync-credential']);
    if (!rows.length) return null;
    try {
      const stored = JSON.parse(rows[0].config_value);
      if (typeof stored.identity !== 'string' || typeof stored.encrypted !== 'string') throw new Error();
      return stored as { identity: string; encrypted: string };
    } catch { throw new Error('SOURCE_SAVED_CREDENTIAL_UNAVAILABLE'); }
  }

  async credentialStatus(actor: ActorContext, config?: SourceConfig | null) {
    requireSourceReader(actor);
    if (config === undefined) config = await this.load(actor);
    const identity = config ? this.credentialIdentity(config) : '';
    try {
      const stored = await this.savedCredential();
      return { identity, hasSavedToken: Boolean(stored && stored.identity === identity), hasStoredToken: Boolean(stored) };
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'SOURCE_SAVED_CREDENTIAL_UNAVAILABLE') throw error;
      return { identity, hasSavedToken: false, hasStoredToken: true, error: error.message };
    }
  }

  private async persistCredential(actor: ActorContext, config: SourceConfig, rawCred: string) {
    if (!rawCred || rawCred.length > 16_384) throw new Error('SOURCE_CREDENTIAL_INVALID');
    const identity = this.credentialIdentity(config);
    let encrypted: string;
    try { encrypted = encryptData(JSON.stringify({ identity, token: rawCred })); } catch { throw new Error('SOURCE_CREDENTIAL_ENCRYPTION_UNAVAILABLE'); }
    await this.executor().execute('REPLACE INTO system_config (config_key, config_value) VALUES (?, ?)', ['source.sync-credential', JSON.stringify({ identity, encrypted })]);
    await auditLogManager.logConfigChange({ userId: String(actor.userId), username: actor.username, configKey: 'source.sync-credential', newValue: { hasSavedToken: true } });
  }

  async saveCredential(actor: ActorContext, rawCred: string, expectedIdentity?: string) {
    requireSourceAdmin(actor);
    if (this.syncing) throw new Error('SOURCE_SYNC_BUSY');
    const config = await this.load(actor);
    if (!config) throw new Error('SOURCE_NOT_CONFIGURED');
    this.checkIdentity(config, expectedIdentity);
    if (rawCred) await this.persistCredential(actor, config, rawCred);
    return this.credentialStatus(actor);
  }

  async deleteCredential(actor: ActorContext, expectedIdentity?: string) {
    requireSourceAdmin(actor);
    if (this.syncing) throw new Error('SOURCE_SYNC_BUSY');
    const config = await this.load(actor);
    if (config) this.checkIdentity(config, expectedIdentity);
    await this.executor().execute('DELETE FROM system_config WHERE config_key = ?', ['source.sync-credential']);
    await auditLogManager.logConfigChange({ userId: String(actor.userId), username: actor.username, configKey: 'source.sync-credential', newValue: { hasSavedToken: false } });
    return this.credentialStatus(actor);
  }

  private async resolveCredential(config: SourceConfig) {
    const stored = await this.savedCredential(), identity = this.credentialIdentity(config);
    if (!stored || stored.identity !== identity) throw new Error('SOURCE_CREDENTIAL_INVALID');
    try {
      const credential = JSON.parse(decryptData(stored.encrypted));
      if (credential.identity !== identity || typeof credential.token !== 'string' || !credential.token || credential.token.length > 16_384) throw new Error();
      return credential.token as string;
    } catch { throw new Error('SOURCE_SAVED_CREDENTIAL_UNAVAILABLE'); }
  }

  private deployment() { return readDeploymentBinding(); }

  private verification(manifest: SourceManifest) {
    let deployment: ReturnType<typeof readDeploymentBinding>;
    try { deployment = this.deployment(); } catch { return { status: 'repository-unbound' as const, reason: 'SOURCE_DEPLOYMENT_UNKNOWN' }; }
    const reason = manifest.commitSha !== deployment.commitSha ? 'SOURCE_COMMIT_MISMATCH'
      : manifest.treeDigest !== deployment.treeDigest ? 'SOURCE_TREE_MISMATCH'
      : manifest.completeness === 'partial' ? 'SOURCE_SNAPSHOT_PARTIAL' : undefined;
    return { status: reason ? 'repository-unbound' as const : 'deployment-verified' as const, reason, deployment };
  }

  private async current(config: SourceConfig, snapshots: SourceSnapshotService): Promise<SourceManifest> {
    const [rows] = await this.executor().execute('SELECT config_value FROM system_config WHERE config_key = ?', [this.snapshotKey(config)]);
    if (!rows.length) throw new Error('SOURCE_NOT_SYNCED');
    let ref: SnapshotReference;
    try { ref = JSON.parse(rows[0].config_value); } catch { throw new Error('SOURCE_SNAPSHOT_UNTRUSTED'); }
    if (!ref || typeof ref.releaseId !== 'string' || !/^[a-f0-9]{40}$/.test(ref.commitSha) || !/^[a-f0-9]{64}$/.test(ref.treeDigest)) throw new Error('SOURCE_SNAPSHOT_UNTRUSTED');
    const manifest = await snapshots.manifest(ref.releaseId, ref);
    if (manifest.projectId !== config.repositoryPath || (manifest.repository && JSON.stringify(manifest.repository) !== JSON.stringify(this.repository(config)))
      || (config.allowedPaths.length > 0 && manifest.files.some(f => !config.allowedPaths.some(p => f.path.startsWith(p))))) throw new Error('SOURCE_SNAPSHOT_POLICY_CHANGED');
    return manifest;
  }

  async sync(actor: ActorContext, rawCred: string, options: { retainToken?: boolean; expectedIdentity?: string } = {}) {
    requireSourceAdmin(actor);
    if (this.syncing) throw new Error('SOURCE_SYNC_BUSY');
    this.syncing = true;
    const startedAt = Date.now(); let stageStartedAt = startedAt, stage = 'config', activeCred = rawCred;
    const reportStage = () => { const now = Date.now(); console.info('[source-sync]', { stage, elapsedMs: now - startedAt, stageMs: now - stageStartedAt }); stageStartedAt = now; };
    try {
      const config = await this.load(actor);
      if (!config) throw new Error('SOURCE_NOT_CONFIGURED');
      this.checkIdentity(config, options.expectedIdentity);
      if (!activeCred) activeCred = await this.resolveCredential(config);
      const snapshots = this.snapshots();
      reportStage(); stage = 'fetch';
      const fetched = await new GitSourceConnector(this.allowedOrigins, resolve(process.env.SLIDE_SOURCE_ROOT ?? './data/source-snapshots'))
        .fetchFiles({ ...config, provider: config.provider ?? 'gitlab', token: activeCred, tokenExpiresAt: new Date(Date.now() + 15 * 60_000).toISOString() });
      reportStage();
      const repository = this.repository(config);
      const releaseId = 'source-' + hash({ repository, projectId: config.repositoryPath, commitSha: fetched.commitSha, files: describeSourceFiles(fetched.files), skippedFiles: fetched.skippedFiles });
      stage = 'snapshot';
      const manifest = await snapshots.publish({ releaseId, commitSha: fetched.commitSha, projectId: config.repositoryPath, repository }, fetched.files, fetched.skippedFiles);
      reportStage();
      const reference = { releaseId, commitSha: manifest.commitSha, treeDigest: manifest.treeDigest };
      stage = 'manifest';
      await this.executor().execute('REPLACE INTO system_config (config_key, config_value) VALUES (?, ?)', [this.snapshotKey(config), JSON.stringify(reference)]);
      reportStage();
      if (options.retainToken) await this.persistCredential(actor, config, activeCred);
      const verification = this.verification(manifest);
      await auditLogManager.logToolCall({ userId: String(actor.userId), username: actor.username, toolName: 'source_sync', toolParams: { ...reference, verification, completeness: manifest.completeness, skippedCount: fetched.skippedFiles.length, warningCount: manifest.warnings?.length ?? 0 }, result: 'success' });
      console.info('[source-sync]', { stage, elapsedMs: Date.now() - startedAt, commitSha: manifest.commitSha, files: manifest.files.length, skipped: fetched.skippedFiles.length });
      return { ...manifest, verification };
    } catch (error) {
      const errorCode = safeSourceErrorCode(error, 'SOURCE_SYNC_FAILED');
      console.error('[source-sync]', { stage, elapsedMs: Date.now() - startedAt, errorCode });
      await auditLogManager.logToolCall({ userId: String(actor.userId), username: actor.username, toolName: 'source_sync', toolParams: { stage }, result: 'failure', errorMessage: errorCode });
      throw error;
    } finally { activeCred = ''; this.syncing = false; }
  }

  async inspect(actor: ActorContext, mode: 'manifest' | 'search' | 'read' | 'symbol', args: Record<string, unknown> = {}, model = false) {
    requireSourceReader(actor);
    if (!this.readBudget.allow()) throw new Error('SOURCE_RATE_LIMITED');
    if (this.readsInFlight >= 2) throw new Error('SOURCE_READ_BUSY');
    this.readsInFlight++;
    const audit = { userId: String(actor.userId), username: actor.username, toolName: 'source_' + mode };
    try {
      const config = await this.load(actor);
      if (!config) throw new Error('SOURCE_NOT_CONFIGURED');
      if (model && !config.allowModelContent) throw new Error('SOURCE_MODEL_EGRESS_DENIED');
      const snapshots = this.snapshots(), manifest = await this.current(config, snapshots);
      const source = { releaseId: manifest.releaseId, commitSha: manifest.commitSha, treeDigest: manifest.treeDigest, completeness: manifest.completeness ?? 'complete', warningCount: manifest.warnings?.length ?? 0, verification: this.verification(manifest), interpretation: 'implementation-intent' as const };
      const result = mode === 'manifest' ? { ...manifest, verification: source.verification }
        : mode === 'search' ? { matches: await snapshots.search(manifest.releaseId, manifest, args.query as string), source }
        : mode === 'symbol' ? { matches: await snapshots.symbols(manifest.releaseId, manifest, args.name as string), source }
        : { ...await snapshots.read(manifest.releaseId, manifest, args.path as string, args.startLine as number, args.endLine as number), warnings: (manifest.warnings ?? []).filter(w => w.path === args.path), source };
      await auditLogManager.logToolCall({ ...audit, toolParams: source, result: 'success' });
      return result;
    } catch (error) {
      await auditLogManager.logToolCall({ ...audit, result: 'failure', errorMessage: safeSourceErrorCode(error) });
      throw error;
    } finally { this.readsInFlight--; }
  }
}
export const sourceManagementService = new SourceManagementService();
