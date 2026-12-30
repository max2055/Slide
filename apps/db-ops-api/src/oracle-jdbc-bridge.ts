import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, resolve } from 'node:path';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import oracledb from 'oracledb';

const API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_RUNTIME_DIR = resolve(API_ROOT, '.runtime/oracle-bridge');
const DEFAULT_CONTAINER_DIR = '/opt/oracle-bridge';
const BRIDGE_SOURCE_PATH = resolve(API_ROOT, 'oracle-jdbc-bridge/OracleJdbcBridge.java');
const DEFAULT_DEV_DOCKER_IMAGE = 'slide-hertzbeat-p0-runtime:ubuntu24-java25';
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 75_000;
const JVM_FLAGS = ['-Xms16m', '-Xmx128m', '-Djava.awt.headless=true', '-Doracle.jdbc.fanEnabled=false', '-Djava.security.egd=file:/dev/./urandom'];

export interface OracleJdbcRuntimeSpec { mode: 'native' | 'docker-dev'; command: string; args: string[]; description: string; }
export interface OracleJdbcPoolConfig { user: string; password: string; connectString: string; connectTimeoutMs?: number; readTimeoutMs?: number; }
export interface OracleJdbcError extends Error { errorNum?: number; code?: string; sqlState?: string; }
interface BridgeResponse { id?: string; ok?: boolean; data?: any; error?: { message?: string; errorNum?: number; code?: string; sqlState?: string }; }
interface PendingRequest { resolve: (data: any) => void; reject: (err: Error) => void; timer: NodeJS.Timeout; op: string; }
export interface OracleJdbcBridgeTransport {
  request(op: string, payload?: Record<string, unknown>, timeoutMs?: number): Promise<any>;
  registerConnection(connId: number): void; unregisterConnection(connId: number): void; shutdown(): Promise<void>;
}

const javaBinaryCheckCache = new Map<string, boolean>();
const dockerImageCheckCache = new Map<string, boolean>();

function cachedSpawnOk(cache: Map<string, boolean>, key: string, cmd: string, args: string[]): boolean {
  if (cache.has(key)) return cache.get(key)!;
  let ok = false;
  try { ok = spawnSync(cmd, args, { stdio: 'ignore', timeout: 3_000 }).status === 0; } catch { ok = false; }
  cache.set(key, ok);
  return ok;
}
const isUsableJavaBinary = (bin: string) => cachedSpawnOk(javaBinaryCheckCache, bin, bin, ['-version']);
const hasLocalDockerImage = (img: string) => cachedSpawnOk(dockerImageCheckCache, img, 'docker', ['image', 'inspect', img]);
const firstExisting = (paths: Array<string | undefined>, exists: (p: string) => boolean = existsSync): string | null =>
  paths.find((p): p is string => Boolean(p && exists(p))) ?? null;

export function resolveOracleJdbcRuntime(
  env: NodeJS.ProcessEnv = process.env,
  checks: { exists?: (p: string) => boolean; checkJava?: (bin: string) => boolean; checkDockerImage?: (image: string) => boolean } = {},
): OracleJdbcRuntimeSpec | null {
  if (env.SLIDE_ORACLE_JDBC_BRIDGE_ENABLED === 'false') return null;
  if (env.VITEST && !checks.exists && env.SLIDE_ORACLE_JDBC_BRIDGE_ENABLED !== 'true' && env.NODE_ORACLEDB_DRIVER_MODE?.trim().toLowerCase() !== 'jdbc'
    && !env.SLIDE_ORACLE_JDBC_JAVA_BIN && !env.SLIDE_ORACLE_JDBC_JAR) return null;

  const exists = checks.exists ?? existsSync, checkJava = checks.checkJava ?? isUsableJavaBinary, checkDocker = checks.checkDockerImage ?? hasLocalDockerImage;
  const ojdbcJar = firstExisting([env.SLIDE_ORACLE_JDBC_JAR?.trim() || undefined, resolve(DEFAULT_RUNTIME_DIR, 'ojdbc8.jar'), resolve(DEFAULT_CONTAINER_DIR, 'ojdbc8.jar')], exists);
  if (!ojdbcJar) return null;
  const orai18nJar = firstExisting([
    env.SLIDE_ORACLE_JDBC_I18N_JAR?.trim() || undefined,
    resolve(dirname(ojdbcJar), 'orai18n.jar'),
    resolve(DEFAULT_RUNTIME_DIR, 'orai18n.jar'),
    resolve(DEFAULT_CONTAINER_DIR, 'orai18n.jar'),
  ], exists);
  const bridgeJar = firstExisting([env.SLIDE_ORACLE_JDBC_BRIDGE_JAR?.trim() || undefined, resolve(DEFAULT_RUNTIME_DIR, 'oracle-jdbc-bridge.jar'), resolve(DEFAULT_CONTAINER_DIR, 'oracle-jdbc-bridge.jar')], exists);
  const bridgeSource = exists(BRIDGE_SOURCE_PATH) ? BRIDGE_SOURCE_PATH : null;
  if (!bridgeJar && !bridgeSource) return null;

  const javaCandidates = [
    env.SLIDE_ORACLE_JDBC_JAVA_BIN?.trim() || undefined,
    resolve(DEFAULT_RUNTIME_DIR, 'jre/bin/java'), resolve(DEFAULT_CONTAINER_DIR, 'jre/bin/java'),
    env.JAVA_HOME?.trim() ? resolve(env.JAVA_HOME.trim(), 'bin/java') : undefined,
  ];
  const nativeJava = javaCandidates.find((c): c is string => Boolean(c && exists(c) && checkJava(c))) ?? (checkJava('java') ? 'java' : null);
  if (nativeJava) {
    const cp = (bridgeJar ? [bridgeJar, ojdbcJar] : [ojdbcJar]).concat(orai18nJar ? [orai18nJar] : []).join(delimiter);
    return {
      mode: 'native', command: nativeJava,
      args: bridgeJar ? [...JVM_FLAGS, '-cp', cp, 'OracleJdbcBridge'] : [...JVM_FLAGS, '-cp', cp, bridgeSource!],
      description: `native(${nativeJava}, ${bridgeJar ? 'jar' : 'source'})`,
    };
  }

  const dockerImage = env.SLIDE_ORACLE_JDBC_DOCKER_IMAGE?.trim() || (env.NODE_ENV !== 'production' ? DEFAULT_DEV_DOCKER_IMAGE : '');
  if (!dockerImage || !checkDocker(dockerImage)) return null;
  const ojdbcDir = dirname(ojdbcJar), ojdbcName = ojdbcJar.slice(ojdbcDir.length + 1), mounts = ['-v', `${ojdbcDir}:/rt:ro`];
  const cpEntries: string[] = [];
  let bridgeDir: string | null = null;
  if (bridgeJar) {
    bridgeDir = dirname(bridgeJar);
    const jarName = bridgeJar.slice(bridgeDir.length + 1);
    if (bridgeDir === ojdbcDir) cpEntries.push(`/rt/${jarName}`, `/rt/${ojdbcName}`);
    else { mounts.push('-v', `${bridgeDir}:/bridge:ro`); cpEntries.push(`/bridge/${jarName}`, `/rt/${ojdbcName}`); }
  } else {
    mounts.push('-v', `${dirname(bridgeSource!)}:/src:ro`);
    cpEntries.push(`/rt/${ojdbcName}`);
  }
  if (orai18nJar) {
    const i18nDir = dirname(orai18nJar), i18nName = orai18nJar.slice(i18nDir.length + 1);
    if (i18nDir === ojdbcDir) cpEntries.push(`/rt/${i18nName}`);
    else if (bridgeDir && i18nDir === bridgeDir) cpEntries.push(`/bridge/${i18nName}`);
    else { mounts.push('-v', `${i18nDir}:/i18n:ro`); cpEntries.push(`/i18n/${i18nName}`); }
  }
  const javaArgs = bridgeJar
    ? [...JVM_FLAGS, '-cp', cpEntries.join(':'), 'OracleJdbcBridge']
    : [...JVM_FLAGS, '-cp', cpEntries.join(':'), '/src/OracleJdbcBridge.java'];
  return { mode: 'docker-dev', command: 'docker', args: ['run', '--rm', '-i', '--network', 'host', ...mounts, dockerImage, 'java', ...javaArgs], description: `docker-dev(${dockerImage})` };
}

export const isOracleJdbcBridgeAvailable = (env: NodeJS.ProcessEnv = process.env): boolean => resolveOracleJdbcRuntime(env) !== null;

function buildBridgeError(err?: BridgeResponse['error']): OracleJdbcError {
  const error = new Error(err?.message || 'Oracle JDBC bridge error') as OracleJdbcError;
  if (typeof err?.errorNum === 'number' && err.errorNum > 0) error.errorNum = err.errorNum;
  if (typeof err?.code === 'string' && err.code) error.code = err.code;
  if (typeof err?.sqlState === 'string' && err.sqlState) error.sqlState = err.sqlState;
  return error;
}

export function isOracle11gThinUnsupportedError(error: unknown): boolean {
  if (!error) return false;
  const rec = error as { code?: unknown; message?: unknown };
  if (typeof rec.code === 'string' && rec.code.trim()) {
    const code = rec.code.trim().toUpperCase();
    return code === 'NJS-138' || code === 'ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE';
  }
  const msg = (error instanceof Error ? error.message : String(rec.message ?? error)).trim();
  return /^(?:连接失败[：:]\s*)?(?:NJS-138|ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE)(?=$|[\s:：,.)\]])/i.test(msg);
}

export class OracleJdbcBridgeSupervisor implements OracleJdbcBridgeTransport {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: ReadlineInterface | null = null;
  private pending = new Map<string, PendingRequest>();
  private openConnections = new Set<number>();
  private nextSeq = 1;
  private idleTimer: NodeJS.Timeout | null = null;
  private shuttingDown = false;
  private exitHookRegistered = false;

  constructor(
    private readonly runtimeResolver: () => OracleJdbcRuntimeSpec | null = () => resolveOracleJdbcRuntime(),
    private readonly idleTimeoutMs: number = Number(process.env.SLIDE_ORACLE_JDBC_IDLE_MS) || DEFAULT_IDLE_TIMEOUT_MS,
  ) {}

  private clearIdleTimer(): void { if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; } }

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer();
    if (!this.child || this.openConnections.size > 0 || this.pending.size > 0 || this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => { if (!this.openConnections.size && !this.pending.size) void this.shutdown(); }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private ensureProcess(): ChildProcessWithoutNullStreams {
    if (this.child && !this.child.killed && this.child.exitCode === null) return this.child;
    const spec = this.runtimeResolver();
    if (!spec) throw new Error('ORACLE_JDBC_BRIDGE_UNAVAILABLE: Java ojdbc8 bridge runtime is not provisioned (missing JRE or ojdbc8.jar).');

    this.shuttingDown = false;
    const child = spawn(spec.command, spec.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    const rl = createInterface({ input: child.stdout });
    this.rl = rl;
    rl.on('line', line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: BridgeResponse;
      try { msg = JSON.parse(trimmed) as BridgeResponse; } catch { return; }
      const id = msg.id ? String(msg.id) : '', waiter = this.pending.get(id);
      if (!waiter) return;
      this.pending.delete(id); clearTimeout(waiter.timer);
      if (msg.ok) waiter.resolve(msg.data); else waiter.reject(buildBridgeError(msg.error));
      this.scheduleIdleShutdown();
    });
    child.stderr.on('data', chunk => { const text = String(chunk).trim(); if (text) console.warn(`[OracleJdbcBridge] ${text}`); });

    const onTerm = (reason: string) => {
      if (this.child === child) { this.child = null; this.rl?.close(); this.rl = null; this.openConnections.clear(); this.clearIdleTimer(); }
      for (const [id, w] of this.pending) { this.pending.delete(id); clearTimeout(w.timer); w.reject(new Error(`Oracle JDBC bridge exited during ${w.op}: ${reason}`)); }
    };
    child.once('error', err => onTerm(err.message));
    child.once('exit', (code, signal) => onTerm(signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`));
    if (!this.exitHookRegistered) {
      this.exitHookRegistered = true;
      process.once('exit', () => {
        if (this.child && this.child.exitCode === null) {
          try { this.child.stdin.end(); } catch { /* ignore */ }
          try { this.child.kill('SIGTERM'); } catch { /* ignore */ }
        }
      });
    }
    console.log(`[OracleJdbcBridge] started (${spec.description})`);
    return child;
  }

  registerConnection(connId: number): void { this.openConnections.add(connId); this.clearIdleTimer(); }
  unregisterConnection(connId: number): void { this.openConnections.delete(connId); this.scheduleIdleShutdown(); }

  request(op: string, payload: Record<string, unknown> = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<any> {
    this.clearIdleTimer();
    const child = this.ensureProcess(), id = String(this.nextSeq++), effectiveTimeout = Math.max(1_000, timeoutMs);
    return new Promise((resolvePromise, rejectPromise) => {
      const rejectPending = (err: Error) => {
        const w = this.pending.get(id);
        if (w) { this.pending.delete(id); clearTimeout(w.timer); w.reject(err); }
      };
      const timer = setTimeout(() => { this.pending.delete(id); rejectPromise(new Error(`Oracle JDBC bridge request timed out (${op}, ${effectiveTimeout}ms)`)); this.scheduleIdleShutdown(); }, effectiveTimeout);
      timer.unref();
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer, op });
      try {
        child.stdin.write(`${JSON.stringify({ id, op, ...payload })}\n`, 'utf8', err => { if (err) rejectPending(err); });
      } catch (err) { rejectPending(err instanceof Error ? err : new Error(String(err))); }
    });
  }

  async shutdown(): Promise<void> {
    this.clearIdleTimer();
    const child = this.child;
    if (!child || child.exitCode !== null || this.shuttingDown) return;
    this.shuttingDown = true;
    try { await this.request('shutdown', {}, 3_000).catch(() => undefined); }
    finally {
      try { child.stdin.end(); } catch { /* ignore */ }
      if (child.exitCode === null) {
        await new Promise<void>(done => {
          const t = setTimeout(() => { try { child.kill('SIGTERM'); } catch { /* ignore */ } done(); }, 1_500);
          t.unref();
          child.once('exit', () => { clearTimeout(t); done(); });
        });
      }
      this.shuttingDown = false;
    }
  }
}

export const sharedOracleJdbcBridge = new OracleJdbcBridgeSupervisor();

export class OracleJdbcBridgeConnection {
  public callTimeout = 0;
  public readonly oracleServerVersionString: string;
  private closed = false;

  constructor(
    private readonly transport: OracleJdbcBridgeTransport,
    private readonly connId: number,
    serverVersion: string,
    private readonly onClose?: (conn: OracleJdbcBridgeConnection) => void,
  ) { this.oracleServerVersionString = serverVersion; }

  async execute(sql: string, binds?: unknown, options?: { maxRows?: number; autoCommit?: boolean; outFormat?: number | string }): Promise<{ rows: any[]; metaData: Array<{ name: string }>; rowsAffected?: number }> {
    if (this.closed) { const err = new Error('NJS-003: invalid connection') as OracleJdbcError; err.code = 'NJS-003'; throw err; }
    const isObj = options?.outFormat === oracledb.OUT_FORMAT_OBJECT || options?.outFormat === 'object';
    const timeoutMs = this.callTimeout > 0 ? this.callTimeout : 0;
    const rpcTimeoutMs = timeoutMs > 0 ? Math.max(timeoutMs + 15_000, 30_000) : DEFAULT_REQUEST_TIMEOUT_MS;
    const data = await this.transport.request('execute', {
      connId: this.connId, sql, ...(binds !== undefined ? { binds } : {}),
      ...(typeof options?.maxRows === 'number' ? { maxRows: options.maxRows } : {}),
      ...(typeof options?.autoCommit === 'boolean' ? { autoCommit: options.autoCommit } : {}),
      outFormat: isObj ? 'object' : 'array', ...(timeoutMs > 0 ? { timeoutMs } : {}),
    }, rpcTimeoutMs);
    return {
      rows: Array.isArray(data?.rows) ? data.rows : [], metaData: Array.isArray(data?.metaData) ? data.metaData : [],
      ...(typeof data?.rowsAffected === 'number' ? { rowsAffected: data.rowsAffected } : {}),
    };
  }

  async commit(): Promise<void> { if (!this.closed) await this.transport.request('commit', { connId: this.connId }, 15_000); }
  async rollback(): Promise<void> { if (!this.closed) await this.transport.request('rollback', { connId: this.connId }, 15_000); }
  async breakExecution(): Promise<void> { if (!this.closed) await this.transport.request('break', { connId: this.connId }, 5_000).catch(() => undefined); }
  async break(): Promise<void> { return this.breakExecution(); }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.(this);
    try { await this.transport.request('close', { connId: this.connId }, 10_000); } finally { this.transport.unregisterConnection(this.connId); }
  }
}

export class OracleJdbcBridgePool {
  public readonly isJdbcBridgePool = true;
  private readonly openConns = new Set<OracleJdbcBridgeConnection>();
  private closed = false;

  constructor(private readonly config: OracleJdbcPoolConfig, private readonly transport: OracleJdbcBridgeTransport = sharedOracleJdbcBridge) {}

  async getConnection(): Promise<OracleJdbcBridgeConnection> {
    if (this.closed) { const err = new Error('NJS-065: connection pool was closed') as OracleJdbcError; err.code = 'NJS-065'; throw err; }
    const connectTimeoutMs = this.config.connectTimeoutMs ?? 10_000;
    const { connectString, user, password } = this.config;
    const opened = await this.transport.request('open', { connectString, user, password, connectTimeoutMs, readTimeoutMs: this.config.readTimeoutMs ?? 60_000 }, Math.max(connectTimeoutMs + 15_000, 30_000));
    const connId = Number(opened?.connId);
    if (!Number.isInteger(connId) || connId <= 0) throw new Error('Oracle JDBC bridge returned invalid connection handle');
    this.transport.registerConnection(connId);
    const conn = new OracleJdbcBridgeConnection(this.transport, connId, String(opened?.serverVersion || ''), c => { this.openConns.delete(c); });
    this.openConns.add(conn);
    return conn;
  }

  async close(_drainTime?: number): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const active = [...this.openConns];
    this.openConns.clear();
    await Promise.allSettled(active.map(c => c.close()));
  }
}

export const createOracleJdbcPool = (config: OracleJdbcPoolConfig, transport: OracleJdbcBridgeTransport = sharedOracleJdbcBridge) => new OracleJdbcBridgePool(config, transport);
export const openOracleJdbcConnection = (config: OracleJdbcPoolConfig, transport: OracleJdbcBridgeTransport = sharedOracleJdbcBridge) => new OracleJdbcBridgePool(config, transport).getConnection();
export const shutdownOracleJdbcBridge = async () => sharedOracleJdbcBridge.shutdown();
export const resetOracleJdbcDetectionCachesForTest = () => { javaBinaryCheckCache.clear(); dockerImageCheckCache.clear(); };
export const oracleBridgeArtifactPaths = () => ({
  runtimeDir: DEFAULT_RUNTIME_DIR, containerDir: DEFAULT_CONTAINER_DIR, sourcePath: BRIDGE_SOURCE_PATH,
  ojdbcPath: firstExisting([process.env.SLIDE_ORACLE_JDBC_JAR?.trim() || undefined, resolve(DEFAULT_RUNTIME_DIR, 'ojdbc8.jar'), resolve(DEFAULT_CONTAINER_DIR, 'ojdbc8.jar')]),
  orai18nPath: firstExisting([process.env.SLIDE_ORACLE_JDBC_I18N_JAR?.trim() || undefined, resolve(DEFAULT_RUNTIME_DIR, 'orai18n.jar'), resolve(DEFAULT_CONTAINER_DIR, 'orai18n.jar')]),
});
