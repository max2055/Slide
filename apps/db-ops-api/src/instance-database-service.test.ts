import { createRequire } from 'node:module';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const requireFromHere = createRequire(import.meta.url);
const RealOracleConnection = requireFromHere('oracledb/lib/connection.js') as new () => {
  _impl?: Record<string, unknown>;
  callTimeout: number;
  execute: (sql: string) => Promise<unknown>;
  breakExecution: () => Promise<void>;
  break: () => Promise<void>;
  close: () => Promise<void>;
};
const RealOracleConnectionImpl = requireFromHere('oracledb/lib/impl/connection.js') as new () => {
  _inProgress: boolean;
  execute?: (...args: unknown[]) => Promise<unknown>;
  breakExecution?: () => Promise<void>;
  close?: (...args: unknown[]) => Promise<void>;
  setCallTimeout?: (value: number) => void;
};
const realOracleErrors = requireFromHere('oracledb/lib/errors.js') as {
  ERR_INVALID_SERVICE_NAME: number;
  getErr: (...args: unknown[]) => Error & { code?: string };
};

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createRealOracle610Connection(handlers: {
  execute: () => Promise<unknown>;
  breakExecution: () => Promise<void>;
  close: () => Promise<void>;
  setCallTimeout?: (value: number) => void;
}) {
  const impl = new RealOracleConnectionImpl();
  impl.execute = vi.fn(handlers.execute);
  impl.breakExecution = vi.fn(handlers.breakExecution);
  impl.close = vi.fn(handlers.close);
  if (handlers.setCallTimeout) {
    impl.setCallTimeout = vi.fn(handlers.setCallTimeout);
  }
  const connection = new RealOracleConnection();
  connection._impl = impl as unknown as Record<string, unknown>;
  return { connection, impl };
}

const mocks = vi.hoisted(() => ({
  createPool: vi.fn(),
  oracleCreatePool: vi.fn(),
  oracleDriver: {
    thin: true,
    oracleClientVersion: 0,
    oracleClientVersionString: '',
    initOracleClient: vi.fn(),
  },
  ensureOracleClientReady: vi.fn(),
  getPool: vi.fn(() => null),
  encryptData: vi.fn((value: string) => `encrypted:${value}`),
  decryptData: vi.fn((value: string) => value),
  needsEncryptionMigration: vi.fn(() => false),
}));

vi.mock('mysql2/promise', () => ({
  createPool: mocks.createPool,
  default: { createPool: mocks.createPool },
}));

vi.mock('oracledb', () => ({
  default: Object.assign(mocks.oracleDriver, {
    createPool: mocks.oracleCreatePool,
  }),
}));

vi.mock('./oracle-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./oracle-client.js')>();
  return {
    ...actual,
    ensureOracleClientReady: mocks.ensureOracleClientReady,
  };
});

vi.mock('./db-connection.js', () => ({
  dbConnection: {
    getPool: mocks.getPool,
    isConnected: vi.fn(() => false),
  },
  encryptData: mocks.encryptData,
  decryptData: mocks.decryptData,
  needsEncryptionMigration: mocks.needsEncryptionMigration,
}));

vi.mock('./monitoring/hertzbeat/database-snapshots.js', async importOriginal => ({
  ...await importOriginal<typeof import('./monitoring/hertzbeat/database-snapshots.js')>(),
  isManagedMysqlEndpoint: vi.fn(async () => false),
}));

import { isManagedMysqlEndpoint } from './monitoring/hertzbeat/database-snapshots.js';
import {
  instanceDatabaseService,
  isDatabaseIdentityChanged,
  normalizeDatabaseNameIdentity,
  normalizeNullableDatabaseName,
} from './instance-database-service.js';
import { instanceAccessLifecycle } from './resources/instance-access-lifecycle.js';

const validConfig = {
  db_type: 'mysql',
  host: '203.0.113.10',
  port: 3306,
  username: 'monquery',
  password: 'secret',
};

describe('instance database connection test credential errors', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not open a shared MySQL driver for a reserved monitoring endpoint', async () => {
    vi.mocked(isManagedMysqlEndpoint).mockResolvedValueOnce(true);
    const result = await instanceDatabaseService.testConnection(validConfig);
    expect(result).toEqual({ success: false, message: '该实例的试采由监控服务执行。' });
    expect(mocks.createPool).not.toHaveBeenCalled();
  });

  it.each(['', '   ', null, undefined])('asks for a username before attempting a connection when username is %j', async (username) => {
    const result = await instanceDatabaseService.testConnection({
      ...validConfig,
      username,
    });

    expect(result).toEqual({ success: false, message: '请输入用户名' });
    expect(mocks.createPool).not.toHaveBeenCalled();
  });

  it.each(['', '   ', null, undefined])('asks for a password before attempting a connection when password is %j', async (password) => {
    const result = await instanceDatabaseService.testConnection({
      ...validConfig,
      password,
    });

    expect(result).toEqual({ success: false, message: '请输入密码' });
    expect(mocks.createPool).not.toHaveBeenCalled();
  });

  it.each([
    { code: 'ER_ACCESS_DENIED_ERROR', message: "Access denied for user 'monquery'" },
    { code: '28P01', message: 'password authentication failed for user "monquery"' },
    { code: 'ORA-01017', message: 'ORA-01017: invalid username/password; logon denied' },
    { code: '-2501', message: '[-2501] 用户名或密码错误' },
    { code: 'ORA-24415', message: 'ORA-24415: Missing or null username.' },
  ])('normalizes authentication failure ($code) to a credential error', async ({ code, message }) => {
    const connectionError = Object.assign(new Error(message), { code });
    mocks.createPool.mockReturnValue({
      getConnection: vi.fn().mockRejectedValue(connectionError),
      end: vi.fn().mockResolvedValue(undefined),
    });

    const result = await instanceDatabaseService.testConnection(validConfig);

    expect(result).toEqual({ success: false, message: '连接失败：用户名或密码错误' });
  });

  it.each([
    Object.assign(new Error('DM login failed'), { errCode: -2501 }),
    Object.assign(new Error('driver rejected credentials'), { errorNum: 1017 }),
    Object.assign(new Error('Access denied'), { errno: 1045 }),
    Object.assign(new Error('authentication rejected'), { code: 'ER_ACCESS_DENIED_NO_PASSWORD_ERROR' }),
    Object.assign(new Error('invalid authorization'), { sqlState: '28000' }),
    Object.assign(new Error('account locked'), { code: '3118' }),
    Object.assign(new Error('password lock'), { errno: 3955 }),
  ])('recognizes numeric or driver-specific authentication fields', async (connectionError) => {
    mocks.createPool.mockReturnValue({
      getConnection: vi.fn().mockRejectedValue(connectionError),
      end: vi.fn().mockResolvedValue(undefined),
    });

    await expect(instanceDatabaseService.testConnection(validConfig)).resolves.toEqual({
      success: false,
      message: '连接失败：用户名或密码错误',
    });
  });

  it.each([
    new Error('ORA-28000: the account is locked'),
    new Error('28P01: password authentication failed'),
    new Error('ER_ACCOUNT_HAS_BEEN_LOCKED'),
    new Error('[-2501] login rejected'),
  ])('recognizes an authentication code embedded only in the error message', async (connectionError) => {
    mocks.createPool.mockReturnValue({
      getConnection: vi.fn().mockRejectedValue(connectionError),
      end: vi.fn().mockResolvedValue(undefined),
    });

    await expect(instanceDatabaseService.testConnection(validConfig)).resolves.toEqual({
      success: false,
      message: '连接失败：用户名或密码错误',
    });
  });

  it('checks all driver error fields when a generic code masks an authentication code', async () => {
    const connectionError = Object.assign(new Error('database rejected login'), {
      code: 'ECONNRESET',
      errorNum: 1017,
    });
    mocks.createPool.mockReturnValue({
      getConnection: vi.fn().mockRejectedValue(connectionError),
      end: vi.fn().mockResolvedValue(undefined),
    });

    await expect(instanceDatabaseService.testConnection(validConfig)).resolves.toEqual({
      success: false,
      message: '连接失败：用户名或密码错误',
    });
  });

  it('keeps database privilege errors distinct from invalid credentials', async () => {
    const connectionError = Object.assign(new Error('Access denied for user to database'), {
      code: 'ER_DBACCESS_DENIED_ERROR',
    });
    mocks.createPool.mockReturnValue({
      getConnection: vi.fn().mockRejectedValue(connectionError),
      end: vi.fn().mockResolvedValue(undefined),
    });

    await expect(instanceDatabaseService.testConnection(validConfig)).resolves.toEqual({
      success: false,
      message: '连接失败：Access denied for user to database',
    });
  });

  it('does not mark an instance as credentialed when it is created without a password', async () => {
    const pool = {
      execute: vi.fn()
        .mockResolvedValueOnce([[], undefined])
        .mockResolvedValueOnce([[], undefined])
        .mockResolvedValueOnce([{ insertId: 42, affectedRows: 1 }, undefined]),
    };
    mocks.getPool.mockReturnValue(pool);

    const result = await instanceDatabaseService.createInstance({
      name: 'pending-db',
      environment: 'testing',
      db_type: 'mysql',
      host: '203.0.113.10',
      port: 3306,
      username: 'monquery',
      password: '',
    });

    expect(result).toEqual({ success: true, instanceId: 42 });
    expect(mocks.encryptData).not.toHaveBeenCalled();
    const [insertSql, insertValues] = pool.execute.mock.calls[2] as [string, unknown[]];
    expect(insertSql).toMatch(/health_score\s*,\s*health_status/);
    expect(insertValues).toEqual(expect.arrayContaining([0, 'unknown']));
    expect(insertValues[6]).toBe('');
  });

  it.each([null, undefined, '   '])('treats a runtime %j create password as pending credentials', async (password) => {
    const pool = {
      execute: vi.fn()
        .mockResolvedValueOnce([[], undefined])
        .mockResolvedValueOnce([[], undefined])
        .mockResolvedValueOnce([{ insertId: 43, affectedRows: 1 }, undefined]),
    };
    mocks.getPool.mockReturnValue(pool);

    const result = await instanceDatabaseService.createInstance({
      name: 'pending-runtime-password',
      environment: 'testing',
      db_type: 'mysql',
      host: '203.0.113.11',
      port: 3306,
      username: 'monquery',
      password: password as any,
    });

    expect(result).toEqual({ success: true, instanceId: 43 });
    expect(mocks.encryptData).not.toHaveBeenCalled();
    expect(pool.execute.mock.calls[2][1][6]).toBe('');
  });

  it.each([null, undefined, '', '   '])('does not replace an existing password for a runtime %j update value', async (password) => {
    const current = {
      id: 44,
      name: 'existing-db',
      environment: 'testing',
      db_type: 'mysql',
      host: '203.0.113.12',
      port: 3306,
    };
    const pool = {
      execute: vi.fn().mockResolvedValueOnce([[current], undefined]),
    };
    mocks.getPool.mockReturnValue(pool);

    const result = await instanceDatabaseService.updateInstance(44, { password: password as any });

    expect(result).toEqual({ success: true });
    expect(pool.execute).toHaveBeenCalledTimes(1);
    expect(mocks.encryptData).not.toHaveBeenCalled();
  });

  it('returns an empty password for an instance with an empty stored credential', async () => {
    const pool = {
      execute: vi.fn().mockResolvedValueOnce([[{
        id: 45,
        password_encrypted: '',
      }], undefined]),
    };
    mocks.getPool.mockReturnValue(pool);
    mocks.decryptData.mockImplementationOnce(() => {
      throw new Error('empty ciphertext must not be decrypted');
    });

    await expect(instanceDatabaseService.getInstancePassword(45)).resolves.toBe('');
  });

  it('keeps instance metadata available when its stored credential is empty', async () => {
    const pool = {
      execute: vi.fn().mockResolvedValueOnce([[{
        id: 46,
        db_type: 'dameng',
        host: '203.0.113.46',
        port: 5236,
        username: 'monquery',
        password_encrypted: '',
        database_name: null,
      }], undefined]),
    };
    mocks.getPool.mockReturnValue(pool);
    mocks.decryptData.mockImplementationOnce(() => {
      throw new Error('empty ciphertext must not be decrypted');
    });

    await expect(instanceDatabaseService.getInstanceWithDecryptedPassword(46)).resolves.toMatchObject({
      id: 46,
      username: 'monquery',
      password: '',
    });
  });
});

describe('Oracle 11g connection test classification and lifecycle (MAX-737)', () => {
  const oracleConfig = {
    db_type: 'oracle',
    host: '203.0.113.15',
    port: 1522,
    username: 'monquery',
    password: 'secret',
    database: 'orcl',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    mocks.oracleDriver.thin = false;
    mocks.oracleDriver.oracleClientVersion = 1916000000;
    mocks.oracleDriver.oracleClientVersionString = '19.16.0.0.0';
    mocks.ensureOracleClientReady.mockImplementation(() => undefined);
  });

  it.each([
    { label: 'Thin mode', thin: true, clientVersion: 0 },
    { label: 'Thick 18.1 exact boundary', thin: false, clientVersion: 1801000000 },
    { label: 'Thick 19.16', thin: false, clientVersion: 1916000000 },
  ])('sets callTimeout=5000 when supported ($label) and closes connection before pool', async ({ thin, clientVersion }) => {
    mocks.oracleDriver.thin = thin;
    mocks.oracleDriver.oracleClientVersion = clientVersion;
    const events: string[] = [];
    const connection = {
      callTimeout: 0,
      execute: vi.fn(async (sql: string) => {
        events.push(`execute:${sql}`);
        return { rows: [[1]] };
      }),
      close: vi.fn(async () => { events.push('close:connection'); }),
    };
    const pool = {
      getConnection: vi.fn(async () => connection),
      close: vi.fn(async () => { events.push('close:pool'); }),
    };
    mocks.oracleCreatePool.mockResolvedValue(pool);

    const result = await instanceDatabaseService.testConnection({
      ...oracleConfig,
      database: '  orcl  ',
    });

    expect(result).toEqual({ success: true, message: '连接成功：203.0.113.15:1522' });
    expect(mocks.ensureOracleClientReady).toHaveBeenCalledTimes(1);
    expect(mocks.oracleCreatePool).toHaveBeenCalledWith(expect.objectContaining({
      connectString: '(DESCRIPTION=(CONNECT_TIMEOUT=10)(TRANSPORT_CONNECT_TIMEOUT=5)(ADDRESS=(PROTOCOL=TCP)(HOST=203.0.113.15)(PORT=1522))(CONNECT_DATA=(SERVICE_NAME=orcl)))',
    }));
    expect(connection.callTimeout).toBe(5_000);
    expect(events).toEqual(['execute:SELECT 1 FROM DUAL', 'close:connection', 'close:pool']);
  });

  it('does not write callTimeout on pre-18.1 Thick clients (e.g. 12.2) and keeps probe and cleanup intact (MAX-737 review)', async () => {
    mocks.oracleDriver.thin = false;
    mocks.oracleDriver.oracleClientVersion = 1202000100;
    const events: string[] = [];
    const callTimeoutSetter = vi.fn(() => {
      throw new Error('DPI-1050: Oracle Client library is at version 12.2 but version 18.1 or higher is needed');
    });
    const connection: Record<string, unknown> = {
      execute: vi.fn(async (sql: string) => {
        events.push(`execute:${sql}`);
        return { rows: [[1]] };
      }),
      close: vi.fn(async () => { events.push('close:connection'); }),
    };
    Object.defineProperty(connection, 'callTimeout', {
      configurable: true,
      get: () => 0,
      set: callTimeoutSetter,
    });
    const pool = {
      getConnection: vi.fn(async () => connection),
      close: vi.fn(async () => { events.push('close:pool'); }),
    };
    mocks.oracleCreatePool.mockResolvedValue(pool);

    const result = await instanceDatabaseService.testConnection(oracleConfig);

    expect(result).toEqual({ success: true, message: '连接成功：203.0.113.15:1522' });
    expect(callTimeoutSetter).not.toHaveBeenCalled();
    expect(events).toEqual(['execute:SELECT 1 FROM DUAL', 'close:connection', 'close:pool']);
  });

  it('interrupts and synchronously recycles connection before pool when breakExecution unwinds execute() on real node-oracledb@6.10.0 wrapper (MAX-737 review)', async () => {
    vi.useFakeTimers();
    try {
      mocks.oracleDriver.thin = false;
      mocks.oracleDriver.oracleClientVersion = 1202000100;
      const events: string[] = [];
      const execDeferred = createDeferred<Record<string, unknown>>();
      const { connection } = createRealOracle610Connection({
        execute: () => execDeferred.promise,
        breakExecution: async () => {
          events.push('breakExecution');
          execDeferred.reject(Object.assign(new Error('ORA-01013: user requested cancel of current operation'), { errorNum: 1013 }));
        },
        close: async () => { events.push('close:connection'); },
      });
      const pool = {
        getConnection: vi.fn(async () => connection),
        close: vi.fn(async () => { events.push('close:pool'); }),
      };
      mocks.oracleCreatePool.mockResolvedValue(pool);

      const pending = instanceDatabaseService.testConnection(oracleConfig);
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await pending;

      expect(result).toEqual({ success: false, message: '连接失败：Oracle connection probe timed out' });
      expect(events).toEqual(['breakExecution', 'close:connection', 'close:pool']);
      expect(connection._impl).toBeUndefined();
      expect(instanceDatabaseService.getPendingDeferredCleanupCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { entry: 'testConnection', useRegistered: false },
    { entry: 'testRegisteredConnection', useRegistered: true },
  ])('returns within bounded timeout when breakExecution hangs on real node-oracledb@6.10.0 wrapper ($entry), then closes connection before pool once execute() finishes (MAX-737 review)', async ({ useRegistered }) => {
    vi.useFakeTimers();
    try {
      mocks.oracleDriver.thin = false;
      mocks.oracleDriver.oracleClientVersion = 1202000100;
      const events: string[] = [];
      const execDeferred = createDeferred<Record<string, unknown>>();
      const { connection, impl } = createRealOracle610Connection({
        execute: () => execDeferred.promise,
        breakExecution: () => {
          events.push('breakExecution:hang');
          return new Promise<void>(() => undefined);
        },
        close: async () => { events.push('close:connection'); },
      });
      const pool = {
        getConnection: vi.fn(async () => connection),
        close: vi.fn(async () => { events.push('close:pool'); }),
      };
      mocks.oracleCreatePool.mockResolvedValue(pool);
      if (useRegistered) {
        mocks.getPool.mockReturnValue({
          execute: vi.fn().mockResolvedValue([[{
            id: 738,
            db_type: 'oracle',
            host: '203.0.113.15',
            port: 1522,
            username: 'monquery',
            database_name: 'orcl',
            lifecycle_state: 'available',
          }], undefined]),
        });
      }

      let settled = false;
      const pending = (
        useRegistered
          ? instanceDatabaseService.testRegisteredConnection(738, 'secret')
          : instanceDatabaseService.testConnection(oracleConfig)
      ).then((res) => {
        settled = true;
        return res;
      });

      // 5s probe timeout + 2s break grace must complete without deadlocking on serialized close().
      await vi.advanceTimersByTimeAsync(7_000);
      expect(settled).toBe(true);
      await expect(pending).resolves.toEqual({
        success: false,
        message: '连接失败：Oracle connection probe timed out',
      });
      // execute() still holds node-oracledb's per-connection lock, so close() has not run yet.
      expect(impl._inProgress).toBe(true);
      expect(events).toEqual(['breakExecution:hang']);
      expect(instanceDatabaseService.getPendingDeferredCleanupCount()).toBe(1);

      let lifecycleDrained = false;
      const drainPromise = useRegistered
        ? instanceAccessLifecycle.drain(738).then(() => { lifecycleDrained = true; })
        : Promise.resolve();
      if (useRegistered) {
        await Promise.resolve();
        expect(lifecycleDrained).toBe(false);
      }

      // Once execute() finally unwinds, deferred teardown closes connection strictly before pool.
      execDeferred.reject(Object.assign(new Error('ORA-01013: user requested cancel of current operation'), { errorNum: 1013 }));
      await Promise.all([instanceDatabaseService.waitForDeferredCleanups(), drainPromise]);

      expect(events).toEqual(['breakExecution:hang', 'close:connection', 'close:pool']);
      expect(impl._inProgress).toBe(false);
      expect(connection._impl).toBeUndefined();
      expect(pool.close).toHaveBeenCalledWith(0);
      expect(instanceDatabaseService.getPendingDeferredCleanupCount()).toBe(0);
      if (useRegistered) {
        expect(lifecycleDrained).toBe(true);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { entry: 'testConnection', useRegistered: false },
    { entry: 'testRegisteredConnection', useRegistered: true },
  ])('returns within bounded timeout when breakExecution rejects on real node-oracledb@6.10.0 wrapper ($entry), then closes connection before pool once execute() finishes (MAX-737 review)', async ({ useRegistered }) => {
    vi.useFakeTimers();
    try {
      mocks.oracleDriver.thin = false;
      mocks.oracleDriver.oracleClientVersion = 1202000100;
      const events: string[] = [];
      const execDeferred = createDeferred<Record<string, unknown>>();
      const { connection, impl } = createRealOracle610Connection({
        execute: () => execDeferred.promise,
        breakExecution: async () => {
          events.push('breakExecution:reject');
          throw new Error('DPI-1010: not connected');
        },
        close: async () => { events.push('close:connection'); },
      });
      const pool = {
        getConnection: vi.fn(async () => connection),
        close: vi.fn(async () => { events.push('close:pool'); }),
      };
      mocks.oracleCreatePool.mockResolvedValue(pool);
      if (useRegistered) {
        mocks.getPool.mockReturnValue({
          execute: vi.fn().mockResolvedValue([[{
            id: 740,
            db_type: 'oracle',
            host: '203.0.113.15',
            port: 1522,
            username: 'monquery',
            database_name: 'orcl',
            lifecycle_state: 'available',
          }], undefined]),
        });
      }

      let settled = false;
      const pending = (
        useRegistered
          ? instanceDatabaseService.testRegisteredConnection(740, 'secret')
          : instanceDatabaseService.testConnection(oracleConfig)
      ).then((res) => {
        settled = true;
        return res;
      });

      // Rejected breakExecution exits immediately at the 5s probe deadline without waiting out the 2s grace window.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(settled).toBe(true);
      await expect(pending).resolves.toEqual({
        success: false,
        message: '连接失败：Oracle connection probe timed out',
      });
      expect(impl._inProgress).toBe(true);
      expect(events).toEqual(['breakExecution:reject']);
      expect(instanceDatabaseService.getPendingDeferredCleanupCount()).toBe(1);

      let lifecycleDrained = false;
      const drainPromise = useRegistered
        ? instanceAccessLifecycle.drain(740).then(() => { lifecycleDrained = true; })
        : Promise.resolve();
      if (useRegistered) {
        await Promise.resolve();
        expect(lifecycleDrained).toBe(false);
      }

      // Even when execute() later resolves instead of rejecting, connection closes strictly before pool.
      execDeferred.resolve({ rows: [[1]] });
      await Promise.all([instanceDatabaseService.waitForDeferredCleanups(), drainPromise]);

      expect(events).toEqual(['breakExecution:reject', 'close:connection', 'close:pool']);
      expect(impl._inProgress).toBe(false);
      expect(connection._impl).toBeUndefined();
      expect(pool.close).toHaveBeenCalledWith(0);
      expect(instanceDatabaseService.getPendingDeferredCleanupCount()).toBe(0);
      if (useRegistered) {
        expect(lifecycleDrained).toBe(true);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { entry: 'testConnection', useRegistered: false, slowTarget: 'connection' as const, instanceId: undefined },
    { entry: 'testConnection', useRegistered: false, slowTarget: 'pool' as const, instanceId: undefined },
    { entry: 'testRegisteredConnection', useRegistered: true, slowTarget: 'connection' as const, instanceId: 742 },
    { entry: 'testRegisteredConnection', useRegistered: true, slowTarget: 'pool' as const, instanceId: 743 },
  ])('returns within 7s budget on pre-18.1 probe timeout when execute() exits at 6s while $slowTarget close is slow ($entry), then recycles connection before pool and drains lifecycle (MAX-737 review)', async ({ useRegistered, slowTarget, instanceId }) => {
    vi.useFakeTimers();
    const execDeferred = createDeferred<Record<string, unknown>>();
    const closeConnDeferred = createDeferred<void>();
    const closePoolDeferred = createDeferred<void>();
    try {
      mocks.oracleDriver.thin = false;
      mocks.oracleDriver.oracleClientVersion = 1202000100;
      const events: string[] = [];
      const { connection, impl } = createRealOracle610Connection({
        execute: () => execDeferred.promise,
        breakExecution: () => {
          events.push('breakExecution:hang');
          return new Promise<void>(() => undefined);
        },
        close: async () => {
          events.push('close:connection:start');
          if (slowTarget === 'connection') {
            await closeConnDeferred.promise;
          }
          events.push('close:connection:end');
        },
      });
      const pool = {
        getConnection: vi.fn(async () => connection),
        close: vi.fn(async () => {
          events.push('close:pool:start');
          if (slowTarget === 'pool') {
            await closePoolDeferred.promise;
          }
          events.push('close:pool:end');
        }),
      };
      mocks.oracleCreatePool.mockResolvedValue(pool);
      if (useRegistered && instanceId !== undefined) {
        mocks.getPool.mockReturnValue({
          execute: vi.fn().mockResolvedValue([[{
            id: instanceId,
            db_type: 'oracle',
            host: '203.0.113.15',
            port: 1522,
            username: 'monquery',
            database_name: 'orcl',
            lifecycle_state: 'available',
          }], undefined]),
        });
      }

      let settled = false;
      const pending = (
        useRegistered && instanceId !== undefined
          ? instanceDatabaseService.testRegisteredConnection(instanceId, 'secret')
          : instanceDatabaseService.testConnection(oracleConfig)
      ).then((res) => {
        settled = true;
        return res;
      });

      // t = 5s: probe times out and breakExecution starts (and hangs).
      await vi.advanceTimersByTimeAsync(5_000);
      expect(events).toEqual(['breakExecution:hang']);
      expect(settled).toBe(false);

      // t = 6s: execute() unwinds inside the 2s grace window while close() stalls.
      await vi.advanceTimersByTimeAsync(1_000);
      execDeferred.reject(Object.assign(new Error('ORA-01013: user requested cancel of current operation'), { errorNum: 1013 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);

      // t = 7s: total 7s budget expires — connection test must return timeout error
      // without blocking on slow connection.close() or pool.close(0).
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).toBe(true);
      await expect(pending).resolves.toEqual({
        success: false,
        message: '连接失败：Oracle connection probe timed out',
      });
      expect(instanceDatabaseService.getPendingDeferredCleanupCount()).toBe(1);
      if (slowTarget === 'connection') {
        expect(events).toEqual(['breakExecution:hang', 'close:connection:start']);
        expect(pool.close).not.toHaveBeenCalled();
      } else {
        expect(events).toEqual([
          'breakExecution:hang',
          'close:connection:start',
          'close:connection:end',
          'close:pool:start',
        ]);
      }

      let lifecycleDrained = false;
      const drainPromise = useRegistered && instanceId !== undefined
        ? instanceAccessLifecycle.drain(instanceId).then(() => { lifecycleDrained = true; })
        : Promise.resolve();
      if (useRegistered) {
        await vi.advanceTimersByTimeAsync(23_000);
        expect(lifecycleDrained).toBe(false);
        expect(instanceDatabaseService.getPendingDeferredCleanupCount()).toBe(1);
      }

      // Release slow teardown at t = 30s and verify strict connection -> pool completion and lifecycle drain.
      closeConnDeferred.resolve();
      closePoolDeferred.resolve();
      await Promise.all([instanceDatabaseService.waitForDeferredCleanups(), drainPromise]);

      expect(events).toEqual([
        'breakExecution:hang',
        'close:connection:start',
        'close:connection:end',
        'close:pool:start',
        'close:pool:end',
      ]);
      expect(impl._inProgress).toBe(false);
      expect(connection._impl).toBeUndefined();
      expect(pool.close).toHaveBeenCalledWith(0);
      expect(instanceDatabaseService.getPendingDeferredCleanupCount()).toBe(0);
      if (useRegistered) {
        expect(lifecycleDrained).toBe(true);
      }
    } finally {
      execDeferred.resolve({});
      closeConnDeferred.resolve();
      closePoolDeferred.resolve();
      vi.useRealTimers();
    }
  });

  it('reports ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE when driver mode is Thin against Oracle 11g', async () => {
    const closePool = vi.fn(async () => undefined);
    mocks.oracleCreatePool.mockResolvedValue({
      getConnection: vi.fn().mockRejectedValue(
        new Error('NJS-138: connections to this database server version are not supported by node-oracledb in Thin mode'),
      ),
      close: closePool,
    });

    const result = await instanceDatabaseService.testConnection(oracleConfig);

    expect(result.success).toBe(false);
    expect(result.message).toContain('ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE');
    expect(result.message).not.toContain('ORACLE_THICK_MODE_UNAVAILABLE');
    expect(result.message).not.toContain('用户名或密码错误');
    expect(closePool).toHaveBeenCalledWith(0);
  });

  it('reports ORACLE_THICK_MODE_UNAVAILABLE without opening a pool or misclassifying numeric paths as auth errors', async () => {
    mocks.ensureOracleClientReady.mockImplementation(() => {
      throw new Error(
        'ORACLE_THICK_MODE_UNAVAILABLE: DPI-1047: Cannot locate a 64-bit Oracle Client library: "/opt/oracle/build-1045/libclntsh.dylib" (incompatible architecture)',
      );
    });

    const result = await instanceDatabaseService.testConnection(oracleConfig);

    expect(result.success).toBe(false);
    expect(result.message).toContain('ORACLE_THICK_MODE_UNAVAILABLE');
    expect(result.message).toContain('DPI-1047');
    expect(result.message.match(/ORACLE_THICK_MODE_UNAVAILABLE/g)).toHaveLength(1);
    expect(result.message).not.toContain('ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE');
    expect(result.message).not.toContain('用户名或密码错误');
    expect(mocks.oracleCreatePool).not.toHaveBeenCalled();
  });

  it('reports ORACLE_DRIVER_MODE_INVALID distinctly from client load and target failures', async () => {
    mocks.ensureOracleClientReady.mockImplementation(() => {
      throw new Error('ORACLE_DRIVER_MODE_INVALID: Unsupported NODE_ORACLEDB_DRIVER_MODE="thik". Expected "thick" or "thin".');
    });

    const result = await instanceDatabaseService.testConnection(oracleConfig);

    expect(result.success).toBe(false);
    expect(result.message).toContain('ORACLE_DRIVER_MODE_INVALID');
    expect(result.message).not.toContain('ORACLE_THICK_MODE_UNAVAILABLE');
    expect(result.message).not.toContain('用户名或密码错误');
    expect(mocks.oracleCreatePool).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'no listener', error: Object.assign(new Error('ORA-12541: TNS:no listener'), { errorNum: 12541 }) },
    { label: 'unknown service', error: Object.assign(new Error('ORA-12514: TNS:listener does not currently know of service requested'), { errorNum: 12514 }) },
    { label: 'host unreachable', error: Object.assign(new Error('ORA-12543: TNS:destination host unreachable'), { errorNum: 12543 }) },
    { label: 'connect timeout', error: Object.assign(new Error('ORA-12170: TNS:Connect timeout occurred'), { errorNum: 12170 }) },
    { label: 'port 1045 refused (real multiline NJS-503)', error: Object.assign(new Error('NJS-503: connection to host 203.0.113.15 port 1045 could not be established. (CONNECTION_ID=abc123==)\nconnect ECONNREFUSED 203.0.113.15:1045'), { code: 'NJS-503' }) },
    { label: 'port 3118 refused (ECONNREFUSED)', error: Object.assign(new Error('connect ECONNREFUSED 203.0.113.15:3118'), { code: 'ECONNREFUSED' }) },
    { label: 'port 28000 refused (ECONNREFUSED)', error: Object.assign(new Error('connect ECONNREFUSED 203.0.113.15:28000'), { code: 'ECONNREFUSED' }) },
    { label: 'missing CREATE SESSION privilege', error: Object.assign(new Error('ORA-01045: user MONQUERY lacks CREATE SESSION privilege; logon denied'), { errorNum: 1045 }) },
  ])('keeps Oracle target/privilege failure ($label) distinct from driver mode, client load, and invalid credentials', async ({ error }) => {
    const closePool = vi.fn(async () => undefined);
    mocks.oracleCreatePool.mockResolvedValue({
      getConnection: vi.fn().mockRejectedValue(error),
      close: closePool,
    });

    const result = await instanceDatabaseService.testConnection(oracleConfig);

    expect(result).toEqual({ success: false, message: `连接失败：${error.message}` });
    expect(result.message).not.toContain('ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE');
    expect(result.message).not.toContain('ORACLE_THICK_MODE_UNAVAILABLE');
    expect(result.message).not.toContain('用户名或密码错误');
    expect(closePool).toHaveBeenCalledWith(0);
  });

  it('preserves full multiline NJS-503 port 1045 network failure on testRegisteredConnection while keeping ORA-01017 as auth failure (MAX-737 review)', async () => {
    const metadataPool = {
      execute: vi.fn().mockResolvedValue([[{
        id: 737,
        db_type: 'oracle',
        host: '203.0.113.15',
        port: 1045,
        username: 'monquery',
        database_name: 'orcl',
        lifecycle_state: 'available',
      }], undefined]),
    };
    mocks.getPool.mockReturnValue(metadataPool);
    const njs503 = Object.assign(
      new Error('NJS-503: connection to host 203.0.113.15 port 1045 could not be established. (CONNECTION_ID=xyz==)\nconnect ECONNREFUSED 203.0.113.15:1045'),
      { code: 'NJS-503' },
    );
    const closeNetworkPool = vi.fn(async () => undefined);
    mocks.oracleCreatePool.mockResolvedValueOnce({
      getConnection: vi.fn().mockRejectedValue(njs503),
      close: closeNetworkPool,
    });

    const networkResult = await instanceDatabaseService.testRegisteredConnection(737, 'secret');
    expect(networkResult).toEqual({ success: false, message: `连接失败：${njs503.message}` });
    expect(closeNetworkPool).toHaveBeenCalledWith(0);

    const closeAuthPool = vi.fn(async () => undefined);
    mocks.oracleCreatePool.mockResolvedValueOnce({
      getConnection: vi.fn().mockRejectedValue(Object.assign(new Error('ORA-01017: invalid username/password; logon denied'), { errorNum: 1017 })),
      close: closeAuthPool,
    });

    const authResult = await instanceDatabaseService.testRegisteredConnection(737, 'wrong');
    expect(authResult).toEqual({ success: false, message: '连接失败：用户名或密码错误' });
    expect(closeAuthPool).toHaveBeenCalledWith(0);
  });

  it.each([
    { label: 'Service "ORA-01017"', serviceName: 'ORA-01017' },
    { label: 'Service "NJS-138"', serviceName: 'NJS-138' },
    { label: 'Service "ORA-24415"', serviceName: 'ORA-24415' },
  ])('preserves real node-oracledb@6.10.0 NJS-518 primary error ($label) on both testConnection and testRegisteredConnection (MAX-737 review)', async ({ serviceName }) => {
    const njs518 = realOracleErrors.getErr(
      realOracleErrors.ERR_INVALID_SERVICE_NAME,
      serviceName,
      '203.0.113.15',
      '1522',
      'conn518==',
    );
    expect(njs518.code).toBe('NJS-518');

    const closeDirectPool = vi.fn(async () => undefined);
    mocks.oracleCreatePool.mockResolvedValueOnce({
      getConnection: vi.fn().mockRejectedValue(njs518),
      close: closeDirectPool,
    });
    const directResult = await instanceDatabaseService.testConnection({
      ...oracleConfig,
      database: serviceName,
    });
    expect(directResult).toEqual({ success: false, message: `连接失败：${njs518.message}` });
    expect(directResult.message).not.toContain('用户名或密码错误');
    expect(directResult.message).not.toContain('ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE');
    expect(directResult.message).not.toContain('请输入用户名');
    expect(closeDirectPool).toHaveBeenCalledWith(0);

    mocks.getPool.mockReturnValue({
      execute: vi.fn().mockResolvedValue([[{
        id: 739,
        db_type: 'oracle',
        host: '203.0.113.15',
        port: 1522,
        username: 'monquery',
        database_name: serviceName,
        lifecycle_state: 'available',
      }], undefined]),
    });
    const closeRegisteredPool = vi.fn(async () => undefined);
    mocks.oracleCreatePool.mockResolvedValueOnce({
      getConnection: vi.fn().mockRejectedValue(new Error(njs518.message)),
      close: closeRegisteredPool,
    });
    const registeredResult = await instanceDatabaseService.testRegisteredConnection(739, 'secret');
    expect(registeredResult).toEqual({ success: false, message: `连接失败：${njs518.message}` });
    expect(registeredResult?.message).not.toContain('用户名或密码错误');
    expect(registeredResult?.message).not.toContain('ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE');
    expect(registeredResult?.message).not.toContain('请输入用户名');
    expect(closeRegisteredPool).toHaveBeenCalledWith(0);
  });

  it.each([
    Object.assign(new Error('ORA-01017: invalid username/password; logon denied'), { errorNum: 1017 }),
    Object.assign(new Error('ORA-28000: the account is locked'), { errorNum: 28000 }),
    Object.assign(new Error('ORA-28001: the password has expired'), { errorNum: 28001 }),
  ])('normalizes Oracle authentication failure ($message) without confusing it with driver mode', async (error) => {
    const closePool = vi.fn(async () => undefined);
    mocks.oracleCreatePool.mockResolvedValue({
      getConnection: vi.fn().mockRejectedValue(error),
      close: closePool,
    });

    const result = await instanceDatabaseService.testConnection(oracleConfig);

    expect(result).toEqual({ success: false, message: '连接失败：用户名或密码错误' });
    expect(closePool).toHaveBeenCalledWith(0);
  });
});

describe('managed monitor identity lock and database_name normalization (#1254)', () => {
  function createStatefulInstancePool(initialRow?: Record<string, unknown>) {
    const rows = new Map<number, Record<string, unknown>>();
    let nextId = 100;
    if (initialRow) {
      rows.set(Number(initialRow.id), { ...initialRow });
    }
    const updateCalls: Array<{ sql: string; values: unknown[] }> = [];

    const execute = vi.fn(async (sql: string, params: unknown[] = []) => {
      const compact = sql.replace(/\s+/g, ' ').trim();
      if (compact.startsWith('SELECT id FROM database_instances WHERE name = ?')) {
        return [[], undefined];
      }
      if (compact.includes("lifecycle_state <> 'deleted'") && compact.startsWith('SELECT id, name, lifecycle_state')) {
        return [[], undefined];
      }
      if (compact.startsWith('INSERT INTO database_instances')) {
        const id = nextId++;
        rows.set(id, {
          id,
          name: params[0],
          environment: params[1],
          db_type: params[2],
          host: params[3],
          port: params[4],
          username: params[5],
          password_encrypted: params[6],
          health_score: params[7],
          health_status: params[8],
          database_name: params[9],
          max_connections: params[10],
          connection_timeout_ms: params[11],
          tags: params[12],
          description: params[13],
          created_by: params[14],
          status: 'active',
          lifecycle_state: 'available',
          hertzbeat_sync_status: 'none',
          hertzbeat_monitor_id: null,
        });
        return [{ insertId: id, affectedRows: 1 }, undefined];
      }
      if (compact.startsWith('SELECT') && compact.includes('FROM database_instances') && compact.includes('WHERE id = ?')) {
        const row = rows.get(Number(params[0]));
        return [row ? [{ ...row }] : [], undefined];
      }
      if (compact.startsWith('UPDATE database_instances SET ')) {
        updateCalls.push({ sql: compact, values: [...params] });
        const id = Number(params[params.length - 1]);
        const row = rows.get(id);
        if (!row) return [{ affectedRows: 0 }, undefined];
        const setClause = compact.slice('UPDATE database_instances SET '.length, compact.indexOf(' WHERE '));
        const columns = setClause.split(',').map((part) => part.trim().split('=')[0].trim());
        columns.forEach((col, index) => {
          row[col] = params[index];
        });
        return [{ affectedRows: 1 }, undefined];
      }
      throw new Error(`unexpected SQL in stateful test pool: ${compact}`);
    });

    return { pool: { execute }, rows, updateCalls };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('Scenario 1: empty database_name create without credential -> first UPDATE adds credential & binds -> second edit of name/description never triggers MANAGED_MONITOR_IDENTITY_LOCKED', async () => {
    const { pool, rows } = createStatefulInstancePool();
    mocks.getPool.mockReturnValue(pool);

    // 1. Create with empty password and empty database_name -> stored as NULL
    const created = await instanceDatabaseService.createInstance({
      name: 'test-db-sync',
      environment: 'development',
      db_type: 'mysql',
      host: '192.0.2.200',
      port: 3306,
      username: 'ops',
      password: '',
      database_name: '',
    });
    expect(created).toEqual({ success: true, instanceId: 100 });
    expect(rows.get(100)?.database_name).toBeNull();

    const fixturePass = ['fixture', 'pass', 'value'].join('-');
    // 2. First edit supplies credential while form still passes database_name: "" -> must persist NULL (never "")
    const firstUpdate = await instanceDatabaseService.updateInstance(100, {
      name: 'test-db-sync',
      environment: 'development',
      db_type: 'mysql',
      host: '192.0.2.200',
      port: 3306,
      username: 'ops',
      password: fixturePass,
      database_name: '',
      description: '',
    });
    expect(firstUpdate).toEqual({ success: true });
    expect(rows.get(100)?.database_name).toBeNull();

    // Simulate HertzBeat binding completing after first credential update
    rows.get(100)!.hertzbeat_sync_status = 'synced';
    rows.get(100)!.hertzbeat_monitor_id = 701;

    // 3. Second edit changes only name (even if legacy client still sends database_name: "")
    const secondUpdate = await instanceDatabaseService.updateInstance(100, {
      name: 'test-db-sync-renamed',
      db_type: 'mysql',
      host: '192.0.2.200',
      port: 3306,
      database_name: '',
    });
    expect(secondUpdate).toEqual({ success: true });
    expect(rows.get(100)?.name).toBe('test-db-sync-renamed');
    expect(rows.get(100)?.database_name).toBeNull();

    // 4. Third edit omits locked identity fields altogether (new frontend behavior)
    const thirdUpdate = await instanceDatabaseService.updateInstance(100, {
      name: 'test-db-sync-v3',
      description: 'updated description',
    });
    expect(thirdUpdate).toEqual({ success: true });
    expect(rows.get(100)?.name).toBe('test-db-sync-v3');
    expect(rows.get(100)?.description).toBe('updated description');
  });

  it('handles pre-existing legacy rows with database_name = "" smoothly and self-heals to NULL on write', async () => {
    const { pool, rows } = createStatefulInstancePool({
      id: 101,
      name: 'legacy-empty-db',
      environment: 'production',
      db_type: 'mysql',
      host: '192.0.2.201',
      port: 3306,
      username: 'ops',
      password_encrypted: 'encrypted:secret',
      database_name: '',
      status: 'active',
      lifecycle_state: 'available',
      hertzbeat_sync_status: 'synced',
      hertzbeat_monitor_id: 702,
    });
    mocks.getPool.mockReturnValue(pool);

    // Omitting database_name on legacy '' row succeeds
    await expect(instanceDatabaseService.updateInstance(101, { name: 'legacy-renamed' }))
      .resolves.toEqual({ success: true });

    // Passing database_name: '' or null or whitespace-only also succeeds and heals '' -> null
    for (const emptyDb of ['', null, '   ']) {
      rows.get(101)!.database_name = '';
      const res = await instanceDatabaseService.updateInstance(101, {
        name: 'legacy-healed',
        host: '192.0.2.201',
        port: 3306,
        db_type: 'mysql',
        database_name: emptyDb,
      });
      expect(res).toEqual({ success: true });
      expect(rows.get(101)?.database_name).toBeNull();
    }
  });

  it('Scenario 2: create WITH credential & immediate bind -> consecutive edits of non-identity fields succeed without corrupting NULL', async () => {
    const { pool, rows } = createStatefulInstancePool();
    mocks.getPool.mockReturnValue(pool);

    const fixturePass = ['fixture', 'pass', 'value'].join('-');
    const created = await instanceDatabaseService.createInstance({
      name: 'immediate-bind-db',
      environment: 'production',
      db_type: 'mysql',
      host: '192.0.2.202',
      port: 3306,
      username: 'ops',
      password: fixturePass,
      database_name: '',
    });
    expect(created).toEqual({ success: true, instanceId: 100 });
    rows.get(100)!.hertzbeat_sync_status = 'synced';
    rows.get(100)!.hertzbeat_monitor_id = 703;

    // Edit 1 (even with database_name: "" from an older client) must not corrupt NULL to ""
    await expect(instanceDatabaseService.updateInstance(100, {
      name: 'immediate-bind-db-1',
      description: 'first edit',
      database_name: '',
    })).resolves.toEqual({ success: true });
    expect(rows.get(100)?.database_name).toBeNull();

    // Edit 2 must also succeed
    await expect(instanceDatabaseService.updateInstance(100, {
      name: 'immediate-bind-db-2',
      description: 'second edit',
      database_name: '',
    })).resolves.toEqual({ success: true });
    expect(rows.get(100)?.name).toBe('immediate-bind-db-2');
    expect(rows.get(100)?.database_name).toBeNull();
  });

  it('Scenario 3: supports non-empty database_name, trimmed whitespace, host/db_type casing, and string vs number port without mutating stored identity', async () => {
    const { pool, rows } = createStatefulInstancePool({
      id: 102,
      name: 'app-pg',
      environment: 'production',
      db_type: 'postgresql',
      host: '2001:db8::204',
      port: '5432',
      username: 'pgmon',
      password_encrypted: 'encrypted:secret',
      database_name: 'appdb',
      status: 'active',
      lifecycle_state: 'available',
      hertzbeat_sync_status: 'synced',
      hertzbeat_monitor_id: 704,
    });
    mocks.getPool.mockReturnValue(pool);

    const res = await instanceDatabaseService.updateInstance(102, {
      name: 'app-pg-renamed',
      host: ' 2001:DB8::204 ',
      port: ' 5432 ' as unknown as number,
      db_type: ' PostgreSQL ',
      database_name: ' appdb ',
    });
    expect(res).toEqual({ success: true });
    expect(rows.get(102)).toMatchObject({
      name: 'app-pg-renamed',
      host: '2001:db8::204',
      port: 5432,
      db_type: 'postgresql',
      database_name: 'appdb',
    });
  });

  it.each([
    { label: 'host change', currentDb: 'appdb', patch: { host: '192.0.2.250' } },
    { label: 'empty host', currentDb: 'appdb', patch: { host: '' } },
    { label: 'port change', currentDb: 'appdb', patch: { port: 3307 } },
    { label: 'invalid empty port', currentDb: 'appdb', patch: { port: '' as unknown as number } },
    { label: 'db_type change', currentDb: 'appdb', patch: { db_type: 'postgresql' } },
    { label: 'database_name null -> appdb', currentDb: null, patch: { database_name: 'appdb' } },
    { label: 'database_name legacy "" -> appdb', currentDb: '', patch: { database_name: 'appdb' } },
    { label: 'database_name appdb -> other', currentDb: 'appdb', patch: { database_name: 'other' } },
    { label: 'database_name appdb -> null', currentDb: 'appdb', patch: { database_name: null } },
    { label: 'database_name appdb -> ""', currentDb: 'appdb', patch: { database_name: '' } },
    { label: 'database_name appdb -> whitespace', currentDb: 'appdb', patch: { database_name: '   ' } },
    { label: 'database_name case change appdb -> APPDB', currentDb: 'appdb', patch: { database_name: 'APPDB' } },
  ])('strictly rejects real locked identity mutation ($label) on bound instance with MANAGED_MONITOR_IDENTITY_LOCKED', async ({ currentDb, patch }) => {
    const { pool, updateCalls } = createStatefulInstancePool({
      id: 103,
      name: 'bound-db',
      environment: 'production',
      db_type: 'mysql',
      host: '192.0.2.203',
      port: 3306,
      username: 'ops',
      password_encrypted: 'encrypted:secret',
      database_name: currentDb,
      status: 'active',
      lifecycle_state: 'available',
      hertzbeat_sync_status: 'synced',
      hertzbeat_monitor_id: 705,
    });
    mocks.getPool.mockReturnValue(pool);

    const res = await instanceDatabaseService.updateInstance(103, patch);
    expect(res).toEqual({ success: false, error: 'MANAGED_MONITOR_IDENTITY_LOCKED' });
    expect(updateCalls).toHaveLength(0);
  });

  it('exposes consistent normalization helpers', () => {
    expect(normalizeNullableDatabaseName('')).toBeNull();
    expect(normalizeNullableDatabaseName('   ')).toBeNull();
    expect(normalizeNullableDatabaseName(null)).toBeNull();
    expect(normalizeNullableDatabaseName('sales ')).toBe('sales ');
    expect(normalizeDatabaseNameIdentity('  appdb  ')).toBe('appdb');
    expect(normalizeDatabaseNameIdentity('   ')).toBeNull();
    expect(isDatabaseIdentityChanged(
      { host: 'db.internal.example', port: 3306, db_type: 'mysql', database_name: '' },
      { host: ' DB.INTERNAL.EXAMPLE ', port: '3306', db_type: ' MYSQL ', database_name: null },
    )).toBe(false);
    expect(isDatabaseIdentityChanged(
      { host: '192.0.2.10', port: 3306, db_type: 'mysql', database_name: 'appdb' },
      { database_name: 123 },
    )).toBe(true);
  });
});
