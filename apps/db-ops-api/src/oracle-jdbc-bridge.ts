/**
 * Managed Java (ojdbc8) internal subprocess bridge for Oracle connections.
 *
 * Allows Slide to connect to Oracle 11g (and 12c+) without installing Oracle
 * Instant Client. Runs as a lazy, idle-reclaimed child process of slide-api
 * over stdin/stdout NDJSON (zero listening ports; credentials pass strictly
 * over stdin memory pipes and are never logged or placed in CLI arguments).
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, resolve } from 'node:path';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import oracledb from 'oracledb';

const __dirname = dirname(fileURLToPath(import.meta.url));
const API_ROOT = resolve(__dirname, '..');
const DEFAULT_RUNTIME_DIR = resolve(API_ROOT, '.runtime/oracle-bridge');
const DEFAULT_CONTAINER_DIR = '/opt/oracle-bridge';
const BRIDGE_SOURCE_PATH = resolve(API_ROOT, 'oracle-jdbc-bridge/OracleJdbcBridge.java');
const DEFAULT_DEV_DOCKER_IMAGE = 'slide-hertzbeat-p0-runtime:ubuntu24-java25';
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 75_000;

export interface OracleJdbcRuntimeSpec {
  mode: 'native' | 'docker-dev';
  command: string;
  args: string[];
  description: string;
}

export interface OracleJdbcPoolConfig {
  user: string;
  password: string;
  connectString: string;
  connectTimeoutMs?: number;
  readTimeoutMs?: number;
}

export interface OracleJdbcError extends Error {
  errorNum?: number;
  code?: string;
  sqlState?: string;
}

interface BridgeResponse {
  id?: string;
  ok?: boolean;
  data?: any;
  error?: {
    message?: string;
    errorNum?: number;
    code?: string;
    sqlState?: string;
  };
}

interface PendingRequest {
  resolve: (data: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  op: string;
}

const javaBinaryCheckCache = new Map<string, boolean>();
const dockerImageCheckCache = new Map<string, boolean>();

function isUsableJavaBinary(javaBin: string): boolean {
  if (javaBinaryCheckCache.has(javaBin)) {
    return javaBinaryCheckCache.get(javaBin)!;
  }
  try {
    // Reject macOS's /usr/bin/java stub (exits non-zero when no JRE is installed).
    const res = spawnSync(javaBin, ['-version'], {
      stdio: 'ignore',
      timeout: 3_000,
    });
    const ok = res.status === 0;
    javaBinaryCheckCache.set(javaBin, ok);
    return ok;
  } catch {
    javaBinaryCheckCache.set(javaBin, false);
    return false;
  }
}

function hasLocalDockerImage(image: string): boolean {
  if (dockerImageCheckCache.has(image)) {
    return dockerImageCheckCache.get(image)!;
  }
  try {
    const res = spawnSync('docker', ['image', 'inspect', image], {
      stdio: 'ignore',
      timeout: 3_000,
    });
    const ok = res.status === 0;
    dockerImageCheckCache.set(image, ok);
    return ok;
  } catch {
    dockerImageCheckCache.set(image, false);
    return false;
  }
}

function firstExisting(paths: Array<string | undefined>): string | null {
  for (const p of paths) {
    if (p && existsSync(p)) return p;
  }
  return null;
}

export function resolveOracleJdbcRuntime(
  env: NodeJS.ProcessEnv = process.env,
  checks: {
    exists?: (p: string) => boolean;
    checkJava?: (bin: string) => boolean;
    checkDockerImage?: (image: string) => boolean;
  } = {},
): OracleJdbcRuntimeSpec | null {
  if (env.SLIDE_ORACLE_JDBC_BRIDGE_ENABLED === 'false') {
    return null;
  }
  // Keep unit tests deterministic and isolated from developer-local .runtime artifacts
  // unless the test explicitly enables the bridge or supplies mock filesystem checks.
  if (
    env.VITEST
    && !checks.exists
    && env.SLIDE_ORACLE_JDBC_BRIDGE_ENABLED !== 'true'
    && env.NODE_ORACLEDB_DRIVER_MODE?.trim().toLowerCase() !== 'jdbc'
    && !env.SLIDE_ORACLE_JDBC_JAVA_BIN
    && !env.SLIDE_ORACLE_JDBC_JAR
  ) {
    return null;
  }

  const exists = checks.exists ?? existsSync;
  const checkJava = checks.checkJava ?? isUsableJavaBinary;
  const checkDocker = checks.checkDockerImage ?? hasLocalDockerImage;

  const findPath = (candidates: Array<string | undefined>): string | null => {
    for (const p of candidates) {
      if (p && exists(p)) return p;
    }
    return null;
  };

  const ojdbcJar = findPath([
    env.SLIDE_ORACLE_JDBC_JAR?.trim() || undefined,
    resolve(DEFAULT_RUNTIME_DIR, 'ojdbc8.jar'),
    resolve(DEFAULT_CONTAINER_DIR, 'ojdbc8.jar'),
  ]);
  if (!ojdbcJar) {
    return null;
  }

  const bridgeJar = findPath([
    env.SLIDE_ORACLE_JDBC_BRIDGE_JAR?.trim() || undefined,
    resolve(DEFAULT_RUNTIME_DIR, 'oracle-jdbc-bridge.jar'),
    resolve(DEFAULT_CONTAINER_DIR, 'oracle-jdbc-bridge.jar'),
  ]);
  const bridgeSource = exists(BRIDGE_SOURCE_PATH) ? BRIDGE_SOURCE_PATH : null;
  if (!bridgeJar && !bridgeSource) {
    return null;
  }

  const javaCandidates = [
    env.SLIDE_ORACLE_JDBC_JAVA_BIN?.trim() || undefined,
    resolve(DEFAULT_RUNTIME_DIR, 'jre/bin/java'),
    resolve(DEFAULT_CONTAINER_DIR, 'jre/bin/java'),
    env.JAVA_HOME?.trim() ? resolve(env.JAVA_HOME.trim(), 'bin/java') : undefined,
  ];

  let nativeJava: string | null = null;
  for (const candidate of javaCandidates) {
    if (candidate && exists(candidate) && checkJava(candidate)) {
      nativeJava = candidate;
      break;
    }
  }
  if (!nativeJava && checkJava('java')) {
    nativeJava = 'java';
  }

  const jvmFlags = [
    '-Xms16m',
    '-Xmx128m',
    '-Djava.awt.headless=true',
    '-Doracle.jdbc.fanEnabled=false',
    '-Djava.security.egd=file:/dev/./urandom',
  ];

  if (nativeJava) {
    const args = bridgeJar
      ? [...jvmFlags, '-cp', `${bridgeJar}${delimiter}${ojdbcJar}`, 'OracleJdbcBridge']
      : [...jvmFlags, '-cp', ojdbcJar, bridgeSource!];
    return {
      mode: 'native',
      command: nativeJava,
      args,
      description: `native(${nativeJava}, ${bridgeJar ? 'jar' : 'source'})`,
    };
  }

  // In non-production local dev (e.g. macOS without a host JRE installed),
  // fall back to spawning the exact same stdio NDJSON bridge inside a local
  // Java container image when available.
  const dockerImage = env.SLIDE_ORACLE_JDBC_DOCKER_IMAGE?.trim()
    || (env.NODE_ENV !== 'production' ? DEFAULT_DEV_DOCKER_IMAGE : '');
  if (dockerImage && checkDocker(dockerImage)) {
    const ojdbcDir = dirname(ojdbcJar);
    const ojdbcName = ojdbcJar.slice(ojdbcDir.length + 1);
    const mounts: string[] = ['-v', `${ojdbcDir}:/rt:ro`];
    let javaArgs: string[];
    if (bridgeJar) {
      const jarDir = dirname(bridgeJar);
      const jarName = bridgeJar.slice(jarDir.length + 1);
      if (jarDir === ojdbcDir) {
        javaArgs = [...jvmFlags, '-cp', `/rt/${jarName}:/rt/${ojdbcName}`, 'OracleJdbcBridge'];
      } else {
        mounts.push('-v', `${jarDir}:/bridge:ro`);
        javaArgs = [...jvmFlags, '-cp', `/bridge/${jarName}:/rt/${ojdbcName}`, 'OracleJdbcBridge'];
      }
    } else {
      mounts.push('-v', `${dirname(bridgeSource!)}:/src:ro`);
      javaArgs = [...jvmFlags, '-cp', `/rt/${ojdbcName}`, '/src/OracleJdbcBridge.java'];
    }
    return {
      mode: 'docker-dev',
      command: 'docker',
      args: ['run', '--rm', '-i', '--network', 'host', ...mounts, dockerImage, 'java', ...javaArgs],
      description: `docker-dev(${dockerImage})`,
    };
  }

  return null;
}

export function isOracleJdbcBridgeAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveOracleJdbcRuntime(env) !== null;
}

function buildBridgeError(err?: BridgeResponse['error']): OracleJdbcError {
  const message = err?.message || 'Oracle JDBC bridge error';
  const error = new Error(message) as OracleJdbcError;
  if (typeof err?.errorNum === 'number' && err.errorNum > 0) {
    error.errorNum = err.errorNum;
  }
  if (typeof err?.code === 'string' && err.code) {
    error.code = err.code;
  }
  if (typeof err?.sqlState === 'string' && err.sqlState) {
    error.sqlState = err.sqlState;
  }
  return error;
}

export function isOracle11gThinUnsupportedError(error: unknown): boolean {
  if (!error) return false;
  const record = error as { code?: unknown; message?: unknown };
  if (typeof record.code === 'string' && record.code.trim()) {
    const code = record.code.trim().toUpperCase();
    return code === 'NJS-138' || code === 'ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE';
  }
  const message = (error instanceof Error ? error.message : String(record.message ?? error)).trim();
  return /^(?:连接失败[：:]\s*)?(?:NJS-138|ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE)(?=$|[\s:：,.)\]])/i.test(message);
}

export interface OracleJdbcBridgeTransport {
  request(op: string, payload?: Record<string, unknown>, timeoutMs?: number): Promise<any>;
  registerConnection(connId: number): void;
  unregisterConnection(connId: number): void;
  shutdown(): Promise<void>;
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

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer();
    if (!this.child || this.openConnections.size > 0 || this.pending.size > 0 || this.idleTimeoutMs <= 0) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      if (this.openConnections.size === 0 && this.pending.size === 0) {
        void this.shutdown();
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private ensureProcess(): ChildProcessWithoutNullStreams {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }
    const spec = this.runtimeResolver();
    if (!spec) {
      throw new Error(
        'ORACLE_JDBC_BRIDGE_UNAVAILABLE: Java ojdbc8 bridge runtime is not provisioned (missing JRE or ojdbc8.jar).',
      );
    }

    this.shuttingDown = false;
    const child = spawn(spec.command, spec.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    const rl = createInterface({ input: child.stdout });
    this.rl = rl;
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: BridgeResponse;
      try {
        msg = JSON.parse(trimmed) as BridgeResponse;
      } catch {
        return;
      }
      const id = msg.id ? String(msg.id) : '';
      const waiter = this.pending.get(id);
      if (!waiter) return;
      this.pending.delete(id);
      clearTimeout(waiter.timer);
      if (msg.ok) {
        waiter.resolve(msg.data);
      } else {
        waiter.reject(buildBridgeError(msg.error));
      }
      this.scheduleIdleShutdown();
    });

    child.stderr.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (text) {
        console.warn(`[OracleJdbcBridge] ${text}`);
      }
    });

    const handleTermination = (reason: string) => {
      if (this.child === child) {
        this.child = null;
        this.rl?.close();
        this.rl = null;
        this.openConnections.clear();
        this.clearIdleTimer();
      }
      for (const [id, waiter] of this.pending) {
        this.pending.delete(id);
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`Oracle JDBC bridge exited during ${waiter.op}: ${reason}`));
      }
    };

    child.once('error', (err) => {
      handleTermination(err.message);
    });
    child.once('exit', (code, signal) => {
      handleTermination(signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`);
    });

    if (!this.exitHookRegistered) {
      this.exitHookRegistered = true;
      process.once('exit', () => {
        if (this.child && this.child.exitCode === null) {
          try {
            this.child.stdin.end();
          } catch { /* ignore */ }
          try {
            this.child.kill('SIGTERM');
          } catch { /* ignore */ }
        }
      });
    }

    console.log(`[OracleJdbcBridge] started (${spec.description})`);
    return child;
  }

  registerConnection(connId: number): void {
    this.openConnections.add(connId);
    this.clearIdleTimer();
  }

  unregisterConnection(connId: number): void {
    this.openConnections.delete(connId);
    this.scheduleIdleShutdown();
  }

  request(op: string, payload: Record<string, unknown> = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<any> {
    this.clearIdleTimer();
    const child = this.ensureProcess();
    const id = String(this.nextSeq++);
    const effectiveTimeout = Math.max(1_000, timeoutMs);

    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`Oracle JDBC bridge request timed out (${op}, ${effectiveTimeout}ms)`));
        this.scheduleIdleShutdown();
      }, effectiveTimeout);
      timer.unref();

      this.pending.set(id, {
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
        op,
      });

      try {
        const line = JSON.stringify({ id, op, ...payload }) + '\n';
        child.stdin.write(line, 'utf8', (writeErr) => {
          if (writeErr) {
            const waiter = this.pending.get(id);
            if (waiter) {
              this.pending.delete(id);
              clearTimeout(waiter.timer);
              waiter.reject(writeErr);
            }
          }
        });
      } catch (err) {
        const waiter = this.pending.get(id);
        if (waiter) {
          this.pending.delete(id);
          clearTimeout(waiter.timer);
          waiter.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  }

  async shutdown(): Promise<void> {
    this.clearIdleTimer();
    const child = this.child;
    if (!child || child.exitCode !== null || this.shuttingDown) {
      return;
    }
    this.shuttingDown = true;
    try {
      await this.request('shutdown', {}, 3_000).catch(() => undefined);
    } finally {
      try {
        child.stdin.end();
      } catch { /* ignore */ }
      if (child.exitCode === null) {
        await new Promise<void>((done) => {
          const killTimer = setTimeout(() => {
            try { child.kill('SIGTERM'); } catch { /* ignore */ }
            done();
          }, 1_500);
          killTimer.unref();
          child.once('exit', () => {
            clearTimeout(killTimer);
            done();
          });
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
  ) {
    this.oracleServerVersionString = serverVersion;
  }

  async execute(
    sql: string,
    binds?: unknown,
    options?: {
      maxRows?: number;
      autoCommit?: boolean;
      outFormat?: number | string;
    },
  ): Promise<{
    rows: any[];
    metaData: Array<{ name: string }>;
    rowsAffected?: number;
  }> {
    if (this.closed) {
      const err = new Error('NJS-003: invalid connection') as OracleJdbcError;
      err.code = 'NJS-003';
      throw err;
    }
    const isObjectFormat =
      options?.outFormat === oracledb.OUT_FORMAT_OBJECT
      || options?.outFormat === 'object';
    const timeoutMs = this.callTimeout > 0 ? this.callTimeout : 0;
    const rpcTimeoutMs = timeoutMs > 0 ? Math.max(timeoutMs + 15_000, 30_000) : DEFAULT_REQUEST_TIMEOUT_MS;

    const data = await this.transport.request(
      'execute',
      {
        connId: this.connId,
        sql,
        ...(binds !== undefined ? { binds } : {}),
        ...(typeof options?.maxRows === 'number' ? { maxRows: options.maxRows } : {}),
        ...(typeof options?.autoCommit === 'boolean' ? { autoCommit: options.autoCommit } : {}),
        outFormat: isObjectFormat ? 'object' : 'array',
        ...(timeoutMs > 0 ? { timeoutMs } : {}),
      },
      rpcTimeoutMs,
    );
    return {
      rows: Array.isArray(data?.rows) ? data.rows : [],
      metaData: Array.isArray(data?.metaData) ? data.metaData : [],
      ...(typeof data?.rowsAffected === 'number' ? { rowsAffected: data.rowsAffected } : {}),
    };
  }

  async commit(): Promise<void> {
    if (this.closed) return;
    await this.transport.request('commit', { connId: this.connId }, 15_000);
  }

  async rollback(): Promise<void> {
    if (this.closed) return;
    await this.transport.request('rollback', { connId: this.connId }, 15_000);
  }

  async breakExecution(): Promise<void> {
    if (this.closed) return;
    await this.transport.request('break', { connId: this.connId }, 5_000).catch(() => undefined);
  }

  async break(): Promise<void> {
    return this.breakExecution();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.(this);
    try {
      await this.transport.request('close', { connId: this.connId }, 10_000);
    } finally {
      this.transport.unregisterConnection(this.connId);
    }
  }
}

export class OracleJdbcBridgePool {
  public readonly isJdbcBridgePool = true;
  private readonly openConns = new Set<OracleJdbcBridgeConnection>();
  private closed = false;

  constructor(
    private readonly config: OracleJdbcPoolConfig,
    private readonly transport: OracleJdbcBridgeTransport = sharedOracleJdbcBridge,
  ) {}

  async getConnection(): Promise<OracleJdbcBridgeConnection> {
    if (this.closed) {
      const err = new Error('NJS-065: connection pool was closed') as OracleJdbcError;
      err.code = 'NJS-065';
      throw err;
    }
    const connectTimeoutMs = this.config.connectTimeoutMs ?? 10_000;
    const { connectString, user, password } = this.config;
    const opened = await this.transport.request(
      'open',
      {
        connectString,
        user,
        password,
        connectTimeoutMs,
        readTimeoutMs: this.config.readTimeoutMs ?? 60_000,
      },
      Math.max(connectTimeoutMs + 15_000, 30_000),
    );
    const connId = Number(opened?.connId);
    if (!Number.isInteger(connId) || connId <= 0) {
      throw new Error('Oracle JDBC bridge returned invalid connection handle');
    }
    this.transport.registerConnection(connId);
    const conn = new OracleJdbcBridgeConnection(
      this.transport,
      connId,
      String(opened?.serverVersion || ''),
      (closedConn) => {
        this.openConns.delete(closedConn);
      },
    );
    this.openConns.add(conn);
    return conn;
  }

  async close(_drainTime?: number): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const active = [...this.openConns];
    this.openConns.clear();
    await Promise.allSettled(active.map(conn => conn.close()));
  }
}

export function createOracleJdbcPool(
  config: OracleJdbcPoolConfig,
  transport: OracleJdbcBridgeTransport = sharedOracleJdbcBridge,
): OracleJdbcBridgePool {
  return new OracleJdbcBridgePool(config, transport);
}

export async function openOracleJdbcConnection(
  config: OracleJdbcPoolConfig,
  transport: OracleJdbcBridgeTransport = sharedOracleJdbcBridge,
): Promise<OracleJdbcBridgeConnection> {
  const pool = new OracleJdbcBridgePool(config, transport);
  return pool.getConnection();
}

/**
 * Helper to clean up the shared Java subprocess in tests or graceful API shutdown.
 */
export async function shutdownOracleJdbcBridge(): Promise<void> {
  await sharedOracleJdbcBridge.shutdown();
}

export function resetOracleJdbcDetectionCachesForTest(): void {
  javaBinaryCheckCache.clear();
  dockerImageCheckCache.clear();
}

export function oracleBridgeArtifactPaths() {
  return {
    runtimeDir: DEFAULT_RUNTIME_DIR,
    containerDir: DEFAULT_CONTAINER_DIR,
    sourcePath: BRIDGE_SOURCE_PATH,
    ojdbcPath: firstExisting([
      process.env.SLIDE_ORACLE_JDBC_JAR?.trim() || undefined,
      resolve(DEFAULT_RUNTIME_DIR, 'ojdbc8.jar'),
      resolve(DEFAULT_CONTAINER_DIR, 'ojdbc8.jar'),
    ]),
  };
}
