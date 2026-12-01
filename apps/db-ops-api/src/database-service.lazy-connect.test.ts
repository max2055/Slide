import { afterEach, describe, expect, it, vi } from 'vitest';
import { databaseService } from './database-service.js';
import { instanceAccessLifecycle } from './resources/instance-access-lifecycle.js';

describe('databaseService lazy connection for newly registered instances', () => {
  afterEach(async () => {
    databaseService.setInstanceConfigLoader(null);
    await databaseService.removeConnection(901).catch(() => undefined);
    await databaseService.removeConnection(902).catch(() => undefined);
    vi.restoreAllMocks();
  });

  it('establishes connection on demand when ensureConnectionAlive is called for a newly created instance', async () => {
    vi.spyOn(instanceAccessLifecycle, 'assertAvailable').mockResolvedValue(undefined);
    const loader = vi.fn(async (id: number) => ({
      name: `db-${id}`,
      config: { host: '10.10.0.10', port: 3306, user: 'ro', password: 'secret', db_type: 'mysql' },
    }));
    const addSpy = vi.spyOn(databaseService, 'addConnection').mockImplementation(async (id, name, config) => {
      (databaseService as any).connections.set(id, {
        id,
        name,
        config,
        pool: { getConnection: async () => ({ ping: async () => undefined, release: () => undefined }) },
        pgClient: null,
        oracleConnection: null,
        oraclePool: null,
        dmConnection: null,
        connected: true,
        db_type: 'mysql',
      });
      return true;
    });
    databaseService.setInstanceConfigLoader(loader);

    const [a, b] = await Promise.all([
      databaseService.ensureConnectionAlive(901),
      databaseService.ensureConnectionAlive(901),
    ]);

    expect(a).toBe(true);
    expect(b).toBe(true);
    // Deduplicated across concurrent requests (/databases, /schema-objects, /execute)
    expect(loader).toHaveBeenCalledTimes(1);
    expect(addSpy).toHaveBeenCalledTimes(1);
  });

  it('returns false cleanly when no loader or credentials are available or instance is removed', async () => {
    vi.spyOn(instanceAccessLifecycle, 'assertAvailable').mockResolvedValue(undefined);
    databaseService.setInstanceConfigLoader(async () => null);
    await expect(databaseService.ensureConnectionAlive(902)).resolves.toBe(false);

    vi.spyOn(instanceAccessLifecycle, 'assertAvailable').mockRejectedValue(new Error('INSTANCE_REMOVED'));
    const loader = vi.fn();
    databaseService.setInstanceConfigLoader(loader);
    await expect(databaseService.ensureConnectionAlive(902)).resolves.toBe(false);
    expect(loader).not.toHaveBeenCalled();
  });
});
