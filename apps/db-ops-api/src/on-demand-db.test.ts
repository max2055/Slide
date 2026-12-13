import { afterEach, describe, expect, it, vi } from 'vitest';
import { databaseService, type DatabaseConnection } from './database-service.js';
import {
  approvalService,
  deterministicSqlRiskLevel,
  evaluateSqlWritePolicy,
  resolveApprovalRiskLevel,
  SQL_WRITE_POLICY_VERSION,
} from './approval-service.js';
import { dbConnection } from './db-connection.js';
import { sqlExecutor } from './sql-executor.js';

describe('Wave 2 (3A + 3B): shared on-demand DB lifecycle and SQL write policy', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    databaseService.disablePersistentConnections();
    // Reset to default test mode (non-disabled, non-on-demand)
    (databaseService as any).persistentConnectionsDisabled = false;
    (databaseService as any).onDemandMode = false;
    await databaseService.closeAllConnections();
  });

  describe('3A: ref-counted on-demand connection factory', () => {
    it('opens zero connections at startup, acquires on demand, shares across concurrent leases, and closes on last release', async () => {
      let openCount = 0;
      let closeCount = 0;
      const fakeConn: DatabaseConnection = {
        id: 77,
        name: 'orders-mysql',
        config: { host: '127.0.0.1', port: 3306, user: 'ro', password: 'secret', db_type: 'mysql' },
        pool: { end: vi.fn(async () => { closeCount += 1; }) } as any,
        pgClient: null,
        oracleConnection: null,
        oraclePool: null,
        dmConnection: null,
        connected: true,
        db_type: 'mysql',
      };

      databaseService.enableOnDemandConnections(async () => ({
        name: 'orders-mysql',
        config: fakeConn.config,
      }));
      expect(databaseService.isOnDemandMode()).toBe(true);
      expect(databaseService.getAllConnections()).toHaveLength(0);

      vi.spyOn(databaseService, 'ensureConnectionAlive').mockImplementation(async (id: number) => {
        if (!(databaseService as any).connections.has(id)) {
          openCount += 1;
          (databaseService as any).connections.set(id, { ...fakeConn });
        }
        return true;
      });
      const removeSpy = vi.spyOn(databaseService, 'removeConnection').mockImplementation(async (id: number) => {
        const c = (databaseService as any).connections.get(id);
        if (c?.pool) await c.pool.end();
        (databaseService as any).connections.delete(id);
      });

      let releaseFirst!: () => void;
      const holdFirst = new Promise<void>(resolve => { releaseFirst = resolve; });

      const lease1 = databaseService.withConnection(77, async (conn) => {
        expect(conn.id).toBe(77);
        await holdFirst;
        return 'first';
      });
      // Give lease1 a tick to acquire
      await new Promise(resolve => setImmediate(resolve));
      expect(openCount).toBe(1);
      expect(closeCount).toBe(0);

      // Concurrent lease2 shares the active connection without premature close
      const lease2 = databaseService.withConnection(77, async (conn) => {
        expect(conn.id).toBe(77);
        return 'second';
      });
      expect(await lease2).toBe('second');
      // Still held by lease1!
      expect(closeCount).toBe(0);
      expect(removeSpy).not.toHaveBeenCalled();

      // Releasing last active lease immediately tears down the connection (0 idle pools)
      releaseFirst();
      expect(await lease1).toBe('first');
      expect(removeSpy).toHaveBeenCalledTimes(1);
      expect(closeCount).toBe(1);
      expect(databaseService.getAllConnections()).toHaveLength(0);
    });

    it('never opens a connection when AbortSignal is already aborted', async () => {
      databaseService.enableOnDemandConnections(async () => ({
        name: 'orders-mysql',
        config: { host: '127.0.0.1', port: 3306, user: 'ro', password: 'secret', db_type: 'mysql' },
      }));
      const ensureSpy = vi.spyOn(databaseService, 'ensureConnectionAlive');
      const controller = new AbortController();
      controller.abort();

      await expect(
        databaseService.withConnection(77, async () => 'never', { signal: controller.signal }),
      ).rejects.toThrow();
      expect(ensureSpy).not.toHaveBeenCalled();
    });
  });

  describe('3B: deterministic SQL risk & low-risk write policy (§6.2 / §6.3)', () => {
    it('does not false-positive write keywords inside safe SELECT string literals', () => {
      const sql = "SELECT 'DROP TABLE users; DELETE FROM orders' AS note";
      const decision = evaluateSqlWritePolicy(sql, 'mysql');
      expect(decision.deterministicRisk).toBe('low');
      expect(decision.reason).toBe('READ_ONLY');
      expect(deterministicSqlRiskLevel(sql, 'mysql')).toBe('low');
    });

    it('classifies bounded single-statement DML as policy-eligible while blocking unbounded mutations and DDL', () => {
      expect(evaluateSqlWritePolicy("INSERT INTO notes (body) VALUES ('ok')", 'mysql')).toMatchObject({
        eligibleLowRiskPolicy: true,
        policyVersion: SQL_WRITE_POLICY_VERSION,
      });
      expect(evaluateSqlWritePolicy("UPDATE notes SET body = 'ok' WHERE id = 42", 'mysql')).toMatchObject({
        eligibleLowRiskPolicy: true,
      });
      expect(evaluateSqlWritePolicy('DELETE FROM notes WHERE id = 42', 'mysql')).toMatchObject({
        eligibleLowRiskPolicy: true,
      });

      // Unbounded writes / tautological WHERE / DDL / multi-statement / session / locking read must NEVER be policy-eligible
      for (const highRiskSql of [
        'DELETE FROM notes',
        'UPDATE notes SET body = \'all\'',
        'DELETE FROM notes WHERE 1 = 1',
        'UPDATE notes SET body = \'x\' WHERE id = 1 OR 1 = 1',
        'DROP TABLE notes',
        'TRUNCATE TABLE notes',
        'ALTER TABLE notes ADD COLUMN c INT',
        'INSERT INTO notes SELECT * FROM archive',
        'UPDATE notes SET body = \'a\' WHERE id = 1; DROP TABLE notes',
        'SET GLOBAL max_connections = 10',
        'SELECT * FROM notes FOR UPDATE',
        'VACUUM',
      ]) {
        const policy = evaluateSqlWritePolicy(highRiskSql, 'mysql');
        expect(policy.eligibleLowRiskPolicy, highRiskSql).toBe(false);
        expect(policy.deterministicRisk, highRiskSql).toBe('high');
        // Model cannot downgrade deterministic high-risk floor
        expect(resolveApprovalRiskLevel(policy.deterministicRisk, 'low'), highRiskSql).toBe('high');
        expect(resolveApprovalRiskLevel(policy.deterministicRisk, 'medium'), highRiskSql).toBe('high');
        expect(resolveApprovalRiskLevel(policy.deterministicRisk, 'critical'), highRiskSql).toBe('critical');
      }
    });

    it('executes policy-authorized low-risk writes with explicit policy_low_risk grant and denies high-risk SQL with 0 driver calls', async () => {
      const executeSpy = vi.spyOn(sqlExecutor, 'executeSql').mockResolvedValue({
        success: true,
        rowCount: 1,
        duration_ms: 4,
        executionState: 'succeeded',
        operationId: 'op-policy-1',
      });
      const poolExecute = vi.fn()
        .mockResolvedValueOnce([{ insertId: 501 }, null]) // INSERT approval_requests
        .mockResolvedValue([{}, null]);                  // writeEvent + UPDATE terminal
      vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute: poolExecute } as any);

      // High-risk SQL denied before DB insert or driver execution
      const denied = await approvalService.executePolicyAuthorizedWrite({
        instance_id: 1,
        db_type: 'mysql',
        sql_text: 'DELETE FROM orders',
        actor_id: 7,
        username: 'dba',
        operation_id: 'op-denied-1',
      });
      expect(denied.success).toBe(false);
      expect(denied.error).toContain('POLICY_WRITE_DENIED');
      expect(executeSpy).not.toHaveBeenCalled();
      expect(poolExecute).not.toHaveBeenCalled();

      // Bounded low-risk DML executes with policy_low_risk marker and never writes fake human approval event
      const ok = await approvalService.executePolicyAuthorizedWrite({
        instance_id: 1,
        db_type: 'mysql',
        sql_text: 'UPDATE orders SET status = \'closed\' WHERE id = 10',
        actor_id: 7,
        username: 'dba',
        target_database: 'shop',
        operation_id: 'op-policy-1',
      });
      expect(ok.success).toBe(true);
      expect(ok.authorization_source).toBe('policy_low_risk');
      expect(ok.policy_version).toBe(SQL_WRITE_POLICY_VERSION);
      expect(executeSpy).toHaveBeenCalledWith(1, "UPDATE orders SET status = 'closed' WHERE id = 10", expect.objectContaining({
        database: 'shop',
        approvalGrant: expect.objectContaining({
          approvalRequestId: 501,
          operationId: 'op-policy-1',
          reviewerId: 7,
          authorizationSource: 'policy_low_risk',
          policyVersion: SQL_WRITE_POLICY_VERSION,
        }),
      }));
      const eventTypes = poolExecute.mock.calls
        .filter(([sql]) => String(sql).includes('INSERT INTO approval_events'))
        .map(([, params]) => params[1]);
      expect(eventTypes).toContain('policy_authorized');
      expect(eventTypes).not.toContain('approved');
    });
  });
});
