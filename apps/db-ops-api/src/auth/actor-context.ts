import { createHash, randomBytes, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { carryChatCredential, recordVerifiedCredential } from './chat-credential.js';
import { dbConnection } from '../db-connection.js';
import { PlatformUnavailableError } from '../lifecycle/platform-unavailable.js';
import { securityEventService } from '../security/security-event-service.js';
import { isInvestigationServiceIdentity, isValidInvestigationServiceIdentity, INVESTIGATION_SERVICE_PERMISSIONS } from './investigation-service-identity.js';

export type InstanceAccessLevel = 'read-only' | 'read-write' | 'admin';

export interface ActorContext {
  readonly principalKind?: 'user' | 'service';
  readonly userId: number; readonly username: string;
  readonly roles: readonly string[]; readonly permissions: readonly string[];
  readonly sessionVersion: number;
  readonly instanceScopes: Readonly<Record<number, InstanceAccessLevel>>;
  readonly requestId: string;
  readonly resourceBoundary?: { readonly instanceIds: readonly number[]; readonly serverIds: readonly number[]; readonly networkDeviceIds: readonly number[] };
}

export class ActorAuthenticationError extends Error {
  constructor(options?: ErrorOptions) {
    super('Authentication failed'); this.name = 'ActorAuthenticationError';
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

export interface QueryExecutor { execute(sql: string, values?: unknown[]): Promise<any>; }
interface TransactionConnection extends QueryExecutor { beginTransaction(): Promise<void>; commit(): Promise<void>; rollback(): Promise<void>; release(): void; }
interface ActorPool extends QueryExecutor { getConnection?(): Promise<TransactionConnection>; }
interface ActorSnapshotRow {
  id: number; username: string; status: string; password_hash?: string; session_version: number;
  role_name: string | null; permission_code: string | null; instance_id: number | null; access_level: InstanceAccessLevel | null;
}

const ACTOR_SNAPSHOT_SQL = `
  SELECT u.id, u.username, u.status, u.password_hash, u.session_version, r.name AS role_name, p.code AS permission_code, ip.instance_id, ip.access_level
  FROM users u
  LEFT JOIN user_roles ur ON ur.user_id = u.id AND (ur.grant_expiry IS NULL OR ur.grant_expiry > NOW())
  LEFT JOIN roles r ON r.id = ur.role_id
  LEFT JOIN role_permissions rp ON rp.role_id = r.id
  LEFT JOIN permissions p ON p.id = rp.permission_id
  LEFT JOIN instance_permissions ip ON ip.user_id = u.id AND (ip.grant_expiry IS NULL OR ip.grant_expiry > NOW())
  WHERE u.id = ?`;

const asAuthErr = (e: unknown): ActorAuthenticationError | PlatformUnavailableError =>
  e instanceof ActorAuthenticationError || e instanceof PlatformUnavailableError ? e : new PlatformUnavailableError(e);

const frozenBoundaryOf = (actor: ActorContext): ActorContext['resourceBoundary'] =>
  actor.resourceBoundary ? Object.freeze({
    instanceIds: Object.freeze([...actor.resourceBoundary.instanceIds]),
    serverIds: Object.freeze([...actor.resourceBoundary.serverIds]),
    networkDeviceIds: Object.freeze([...actor.resourceBoundary.networkDeviceIds]),
  }) : undefined;

async function schemaObjectExists(c: PoolConnection, sql: string, values: string[]): Promise<boolean> {
  const [rows] = await c.execute(sql, values);
  return Number((rows as Array<{ count: number }>)[0]?.count ?? 0) > 0;
}

export async function applyActorSecuritySchema(pool: Pick<Pool, 'getConnection'>): Promise<void> {
  const c = await pool.getConnection();
  try {
    if (!await schemaObjectExists(c, `SELECT COUNT(*) AS count FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, ['users', 'session_version'])) {
      await c.execute(`ALTER TABLE users ADD COLUMN session_version BIGINT UNSIGNED NOT NULL DEFAULT 1 COMMENT 'Incremented when security-sensitive user state changes' AFTER status`);
    }
    if (!await schemaObjectExists(c, `SELECT COUNT(*) AS count FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, ['refresh_tokens', 'session_version'])) {
      await c.execute(`ALTER TABLE refresh_tokens ADD COLUMN session_version BIGINT UNSIGNED NOT NULL DEFAULT 1 COMMENT 'User session version at issuance' AFTER user_id`);
    }
    if (!await schemaObjectExists(c, `SELECT COUNT(*) AS count FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?`, ['refresh_tokens', 'idx_rt_user_session'])) {
      await c.execute(`ALTER TABLE refresh_tokens ADD INDEX idx_rt_user_session (user_id, session_version, revoked)`);
    }
    await c.execute(`CREATE TABLE IF NOT EXISTS chat_session_shares (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, session_id VARCHAR(100) NOT NULL, granted_by INT UNSIGNED NOT NULL,
      recipient_user_id INT UNSIGNED NOT NULL, permission ENUM('read') NOT NULL DEFAULT 'read', created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id), UNIQUE KEY uq_chat_session_share_recipient (session_id, recipient_user_id),
      KEY idx_chat_share_recipient_permission (recipient_user_id, permission), KEY idx_chat_share_grantor (granted_by),
      CONSTRAINT fk_chat_share_session FOREIGN KEY (session_id) REFERENCES chat_sessions (session_id) ON DELETE CASCADE,
      CONSTRAINT fk_chat_share_grantor FOREIGN KEY (granted_by) REFERENCES users (id) ON DELETE CASCADE,
      CONSTRAINT fk_chat_share_recipient FOREIGN KEY (recipient_user_id) REFERENCES users (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  } finally { c.release(); }
}

export class ActorContextService {
  constructor(private readonly poolProvider: () => ActorPool | null = () => dbConnection.getPool() as ActorPool | null) {}

  async loadActiveActor(userId: number, expectedSessionVersion?: number, requestId: string = randomUUID()): Promise<ActorContext> {
    const pool = this.poolProvider();
    if (!pool) throw new PlatformUnavailableError();
    try { return await this.loadActorFrom(pool, userId, expectedSessionVersion, requestId); }
    catch (error) { throw asAuthErr(error); }
  }

  async authenticateAccessToken(jwtValue: string, secret: string, requestId: string = randomUUID()): Promise<ActorContext> {
    let decoded: unknown;
    try { decoded = jwt.verify(jwtValue, secret); }
    catch (error) { throw new ActorAuthenticationError({ cause: error }); }
    const claims = decoded as { userId?: unknown; sessionVersion?: unknown; exp?: number } | null;
    if (!claims || typeof claims !== 'object' || !Number.isInteger(claims.userId) || Number(claims.userId) <= 0
      || !Number.isInteger(claims.sessionVersion) || Number(claims.sessionVersion) <= 0) throw new ActorAuthenticationError();
    const actor = await this.loadActiveActor(Number(claims.userId), Number(claims.sessionVersion), requestId);
    return Number.isFinite(claims.exp) ? recordVerifiedCredential(actor, jwtValue, claims.exp!) : actor;
  }

  loadInvestigationActorFrom(executor: QueryExecutor, userId: number, kind: 'user' | 'service', expectedSessionVersion?: number, requestId: string = randomUUID()): Promise<ActorContext> {
    return this.loadActorFrom(executor, userId, expectedSessionVersion, requestId, kind, true);
  }

  async loadActiveActorOn(executor: QueryExecutor, userId: number, expectedSessionVersion?: number, requestId: string = randomUUID(), locking = false): Promise<ActorContext> {
    try { return await this.loadActorFrom(executor, userId, expectedSessionVersion, requestId, 'user', locking); }
    catch (error) { throw asAuthErr(error); }
  }

  async revalidateActor(actor: ActorContext, requestId: string = randomUUID()): Promise<ActorContext> {
    const resourceBoundary = frozenBoundaryOf(actor);
    const servicePool = actor.principalKind === 'service' ? this.poolProvider() : undefined;
    if (actor.principalKind === 'service' && !servicePool) throw new PlatformUnavailableError();
    const current = actor.principalKind === 'service'
      ? await this.loadInvestigationActorFrom(servicePool!, actor.userId, 'service', actor.sessionVersion, requestId)
      : await this.loadActiveActor(actor.userId, actor.sessionVersion, requestId);
    return carryChatCredential(actor, resourceBoundary ? Object.freeze({ ...current, resourceBoundary }) : current);
  }

  async revalidateActorOn(executor: QueryExecutor, actor: ActorContext, requestId: string = randomUUID(), locking = false): Promise<ActorContext> {
    const resourceBoundary = frozenBoundaryOf(actor);
    const current = actor.principalKind === 'service'
      ? await this.loadInvestigationActorFrom(executor, actor.userId, 'service', actor.sessionVersion, requestId)
      : await this.loadActorFrom(executor, actor.userId, actor.sessionVersion, requestId, 'user', locking);
    return carryChatCredential(actor, resourceBoundary ? Object.freeze({ ...current, resourceBoundary }) : current);
  }

  async issueRefreshToken(actor: ActorContext, expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)): Promise<string> {
    if (actor.principalKind === 'service' || isInvestigationServiceIdentity(actor.username)) throw new ActorAuthenticationError();
    const pool = this.poolProvider();
    if (!pool) throw new PlatformUnavailableError();
    const raw = randomBytes(48).toString('hex');
    try {
      await pool.execute(`INSERT INTO refresh_tokens (token_hash, user_id, session_version, expires_at) VALUES (?, ?, ?, ?)`,
        [createHash('sha256').update(raw).digest('hex'), actor.userId, actor.sessionVersion, expiresAt]);
      return raw;
    } catch (error) { throw asAuthErr(error); }
  }

  async rotateRefreshToken(refreshToken: string, requestId: string = randomUUID(), rotatedExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)): Promise<{ actor: ActorContext; refreshToken: string }> {
    const pool = this.poolProvider();
    if (!pool?.getConnection) throw new PlatformUnavailableError();
    let conn: TransactionConnection | undefined, committed = false;
    try {
      conn = await pool.getConnection();
      await conn.beginTransaction();
      const [rows] = await conn.execute(`SELECT id, user_id, revoked, expires_at, session_version FROM refresh_tokens WHERE token_hash = ? FOR UPDATE`,
        [createHash('sha256').update(refreshToken).digest('hex')]);
      const stored = Array.isArray(rows) ? rows[0] : undefined;
      if (!stored) throw new ActorAuthenticationError();
      if (Boolean(stored.revoked)) {
        await conn.execute('UPDATE refresh_tokens SET revoked = TRUE WHERE user_id = ?', [stored.user_id]);
        await conn.commit(); committed = true;
        await securityEventService.record({ eventType: 'refresh_replay', reasonCode: 'REVOKED_REFRESH_TOKEN_REUSED', actorId: Number(stored.user_id), resourceType: 'user-session', resourceId: String(stored.user_id), requestId }).catch(() => undefined);
        throw new ActorAuthenticationError();
      }
      if (new Date(stored.expires_at).getTime() <= Date.now()) throw new ActorAuthenticationError();
      const currentActor = await this.loadActorFrom(conn, Number(stored.user_id), Number(stored.session_version), requestId);
      const [consumed] = await conn.execute('UPDATE refresh_tokens SET revoked = TRUE WHERE id = ? AND revoked = FALSE', [stored.id]);
      if (Number(consumed?.affectedRows) !== 1) throw new ActorAuthenticationError();
      const rotated = randomBytes(48).toString('hex');
      await conn.execute(`INSERT INTO refresh_tokens (token_hash, user_id, session_version, expires_at) VALUES (?, ?, ?, ?)`,
        [createHash('sha256').update(rotated).digest('hex'), currentActor.userId, currentActor.sessionVersion, rotatedExpiresAt]);
      await conn.commit(); committed = true;
      return { actor: currentActor, refreshToken: rotated };
    } catch (error) {
      if (conn && !committed) { try { await conn.rollback(); } catch { /* fail closed */ } }
      throw asAuthErr(error);
    } finally { conn?.release(); }
  }

  private async loadActorFrom(executor: QueryExecutor, userId: number, expectedSessionVersion: number | undefined, requestId: string, kind: 'user' | 'service' = 'user', currentRead = false): Promise<ActorContext> {
    if (!Number.isInteger(userId) || userId <= 0) throw new ActorAuthenticationError();
    const [rows] = await executor.execute(ACTOR_SNAPSHOT_SQL + (currentRead ? ' FOR SHARE' : ''), [userId]).catch(e => { throw new PlatformUnavailableError(e); });
    if (!Array.isArray(rows) || !rows.length) throw new ActorAuthenticationError();
    const actorRows = rows as ActorSnapshotRow[], user = actorRows[0];
    const isService = isInvestigationServiceIdentity(String(user.username), user.password_hash);
    if (kind === 'service' ? !isValidInvestigationServiceIdentity(String(user.username), user.password_hash ?? '') : isService) throw new ActorAuthenticationError();
    const sessionVersion = Number(user.session_version);
    if (user.status !== 'active' || !Number.isInteger(sessionVersion) || sessionVersion <= 0
      || (expectedSessionVersion !== undefined && sessionVersion !== expectedSessionVersion)) throw new ActorAuthenticationError();

    const roles = new Set<string>(), permissions = new Set<string>(), instanceScopes: Record<number, InstanceAccessLevel> = {};
    for (const r of actorRows) {
      if (r.role_name) roles.add(r.role_name);
      if (r.permission_code) permissions.add(r.permission_code);
      if (r.instance_id !== null && r.access_level) instanceScopes[Number(r.instance_id)] = r.access_level;
    }
    if (kind === 'service' && (roles.has('admin') || [...permissions].some(p => !INVESTIGATION_SERVICE_PERMISSIONS.includes(p)))) throw new ActorAuthenticationError();
    if (kind !== 'service' && (String(user.username).toLowerCase() === 'admin' || roles.has('admin'))) permissions.add('*');

    return Object.freeze({
      ...(kind === 'service' ? { principalKind: 'service' as const } : {}),
      userId: Number(user.id), username: String(user.username),
      roles: Object.freeze([...roles].sort()), permissions: Object.freeze([...permissions].sort()),
      sessionVersion, instanceScopes: Object.freeze(instanceScopes), requestId,
    });
  }
}

export function signAccessToken(actor: ActorContext, secret: string, expiresIn: jwt.SignOptions['expiresIn'] = '1h'): string {
  if (actor.principalKind === 'service' || isInvestigationServiceIdentity(actor.username)) throw new ActorAuthenticationError();
  return jwt.sign({ userId: actor.userId, sessionVersion: actor.sessionVersion }, secret, { expiresIn });
}

export const actorContextService = new ActorContextService();
