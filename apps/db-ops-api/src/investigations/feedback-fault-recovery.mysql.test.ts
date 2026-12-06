import { randomUUID } from 'node:crypto';
import mysql, { type PoolConnection, type RowDataPacket } from 'mysql2/promise';
import { beforeAll, afterAll, beforeEach, describe, it, expect } from 'vitest';
import { startFeedbackFixture } from './feedback-test-fixture.js';
import { MysqlInvestigationStore } from './store.js';
import { AgentRunService } from '../adapter/agent-run-service.js';

const LEGACY_LOCK_TEXT = 'Error: Statement aborted because lock(s) could not be acquired immediately and NOWAIT is set.';
const port = Number(process.env.T11_TEST_MYSQL_PORT);

describe.skipIf(!port)('R9 fault-linked recovery verification real MySQL/JWT/HTTP', () => {
  let f: Awaited<ReturnType<typeof startFeedbackFixture>>;
  let targetDb: string;
  let targetPool: mysql.Pool;
  let adminPool: mysql.Pool;

  beforeAll(async () => {
    f = await startFeedbackFixture(port);
    targetDb = `t11_r9_target_${process.pid}_${randomUUID().replaceAll('-', '')}`;
    const password = process.env.T11_TEST_MYSQL_PASSWORD ?? '';
    const config = {
      host: '127.0.0.1',
      port,
      user: 'root',
      password,
      timezone: 'Z',
    };
    adminPool = mysql.createPool(config);
    await adminPool.query(`CREATE DATABASE ${targetDb}`);
    targetPool = mysql.createPool({ ...config, database: targetDb, connectionLimit: 12 });
    await targetPool.query(`
      CREATE TABLE drill_table_a (
        id INT PRIMARY KEY,
        state VARCHAR(32) NOT NULL
      ) ENGINE=InnoDB
    `);
    await targetPool.query(`
      CREATE TABLE drill_table_b (
        id INT PRIMARY KEY,
        state VARCHAR(32) NOT NULL
      ) ENGINE=InnoDB
    `);
  }, 60_000);

  afterAll(async () => {
    await targetPool?.end();
    if (adminPool && /^t11_r9_target_\d+_[a-f0-9]+$/.test(targetDb)) {
      await adminPool.query(`DROP DATABASE IF EXISTS ${targetDb}`);
      await adminPool.end();
    }
    await f?.close();
  });

  beforeEach(async () => {
    await targetPool.query('DELETE FROM drill_table_a');
    await targetPool.query('DELETE FROM drill_table_b');
    await targetPool.query("INSERT INTO drill_table_a (id, state) VALUES (1, 'pending')");
    await targetPool.query("INSERT INTO drill_table_b (id, state) VALUES (1, 'pending')");
  });

  const lockRow = async (table: 'drill_table_a' | 'drill_table_b', id = 1): Promise<PoolConnection> => {
    const holder = await targetPool.getConnection();
    await holder.beginTransaction();
    await holder.query(`SELECT id, state FROM ${table} WHERE id = ? FOR UPDATE`, [id]);
    return holder;
  };

  const unlockRow = async (holder: PoolConnection | null) => {
    if (!holder) return;
    try { await holder.rollback(); } finally { holder.release(); }
  };

  const readState = async (table: 'drill_table_a' | 'drill_table_b', id = 1): Promise<string> => {
    const reader = await targetPool.getConnection();
    try {
      const [rows] = await reader.query<RowDataPacket[]>(`SELECT state FROM ${table} WHERE id = ?`, [id]);
      return String(rows[0]?.state ?? '');
    } finally {
      reader.release();
    }
  };

  const trySettleNowait = async (table: 'drill_table_a' | 'drill_table_b', id = 1) => {
    const from = new Date(Date.now() - 1000).toISOString();
    const worker = await targetPool.getConnection();
    try {
      await worker.beginTransaction();
      await worker.query(`SELECT id, state FROM ${table} WHERE id = ? FOR UPDATE NOWAIT`, [id]);
      await worker.query(`UPDATE ${table} SET state = 'settled' WHERE id = ?`, [id]);
      await worker.commit();
      const observedState = await readState(table, id);
      const to = new Date(Date.now() - 10).toISOString();
      return { ok: true as const, code: null, observedState, from, to, rawText: null };
    } catch (error: any) {
      await worker.rollback().catch(() => {});
      const observedState = await readState(table, id);
      const to = new Date(Date.now() - 10).toISOString();
      return {
        ok: false as const,
        code: String(error?.code ?? 'ER_LOCK_NOWAIT'),
        observedState,
        from,
        to,
        rawText: LEGACY_LOCK_TEXT,
      };
    } finally {
      worker.release();
    }
  };

  const setupCase = async () => {
    const s = await f.seed();
    const capture = async (toolName: string, raw: unknown, callId = randomUUID()) => {
      await f.evidence.transaction(f.owner, s.inv.id, (c: any, record: any, actor: any) =>
        f.evidence.captureToolResult(c, actor, record, s.binding, { id: callId, name: toolName, tool_call_id: callId, content: raw }));
      const [row] = await f.rows('SELECT id FROM investigation_evidence WHERE investigation_id=? AND source_key=?',
        [s.inv.id, Buffer.from(`canonical-tool:${callId}`)]);
      return row.id as string;
    };
    const bindFacts = async (facts: Array<{ statement: string; evidenceIds: string[] }>) => {
      await f.rows(
        `UPDATE investigation_results SET result_json = JSON_SET(result_json, '$.facts', CAST(? AS JSON)) WHERE id = ?`,
        [JSON.stringify(facts), s.result.id],
      );
    };
    const post = (body: Record<string, unknown>, token = f.tokens.operator, key = randomUUID()) =>
      f.app.inject({
        method: 'POST',
        url: `/api/investigations/${s.inv.id}/feedback`,
        headers: { authorization: `Bearer ${token}`, 'idempotency-key': key },
        payload: body,
      });
    const getFb = (token = f.tokens.operator) =>
      f.app.inject({
        method: 'GET',
        url: `/api/investigations/${s.inv.id}/feedback`,
        headers: { authorization: `Bearer ${token}` },
      });
    const state = async () => {
      const [row] = await f.rows('SELECT version, lifecycle, problem_status FROM investigations WHERE id=?', [s.inv.id]);
      return { version: Number(row.version), lifecycle: String(row.lifecycle), problemStatus: String(row.problem_status) };
    };
    return { s, capture, bindFacts, post, getFb, state };
  };

  it('R9-1: verifying side table B:1 never closes legacy unidentified fault on A:1; explicit A:1 linkage closes after real unlock', async () => {
    const c = await setupCase();
    let lockA: PoolConnection | null = null;
    try {
      lockA = await lockRow('drill_table_a', 1);
      const failA = await trySettleNowait('drill_table_a', 1);
      expect(failA.ok).toBe(false);
      expect(failA.code).toBe('ER_LOCK_NOWAIT');
      expect(failA.observedState).toBe('pending');
      const eAFail = await c.capture('order_settlement', failA.rawText!);
      await c.bindFacts([{ statement: 'F1: 表 A 主键 1 结算因行锁失败', evidenceIds: [eAFail] }]);

      const okB = await trySettleNowait('drill_table_b', 1);
      expect(okB.ok).toBe(true);
      expect(okB.observedState).toBe('settled');
      const eBOk = await c.capture('order_settlement', {
        instanceId: 101, operation: 'settle table_b 1',
        target: { schema: targetDb, table: 'drill_table_b', id: 1 },
        outcome: 'committed', observedState: okB.observedState,
        observedFrom: okB.from, observedTo: okB.to,
      });

      // 1a. Close before recovery with E-B-ok -> 400, open/unconfirmed
      const closeBefore = await c.post({
        ...c.s.base, kind: 'close', lifecycle: 'closed', problemStatus: 'resolved',
        verification: { method: '仅使用 B:1 回执关单', from: okB.from, to: okB.to, evidenceIds: [eBOk] },
      });
      expect(closeBefore.statusCode).toBe(400);
      expect(closeBefore.json().error).toBe('INVESTIGATION_INPUT_INVALID');
      expect(await c.state()).toMatchObject({ lifecycle: 'open', problemStatus: 'unconfirmed' });

      // 1b. Save bare human recovery on E-B-ok (no link to E-A-fail) -> 200, open/unconfirmed
      const recB = await c.post({
        ...c.s.base, kind: 'recovery',
        note: '只核验 B:1 成功，A:1 的行锁仍在，尚未恢复',
        verification: { method: '核验 B:1 提交并读回 settled', from: okB.from, to: okB.to, evidenceIds: [eBOk] },
      });
      expect(recB.statusCode).toBe(200);
      const verAfterRecB = recB.json().version;
      expect(await c.state()).toMatchObject({ version: verAfterRecB, lifecycle: 'open', problemStatus: 'unconfirmed' });

      // 1c. Close after B-only recovery still referencing E-B-ok -> MUST REJECT 400!
      const closeAfterRecB = await c.post({
        ...c.s.base, expectedVersion: verAfterRecB, kind: 'close', lifecycle: 'closed', problemStatus: 'resolved',
        verification: { method: '再次仅用 B:1 申请恢复关单', from: okB.from, to: okB.to, evidenceIds: [eBOk] },
      });
      expect(closeAfterRecB.statusCode).toBe(400);
      expect(closeAfterRecB.json().error).toBe('INVESTIGATION_INPUT_INVALID');
      expect(closeAfterRecB.json().detail).toContain(eAFail);
      expect(await c.state()).toMatchObject({ version: verAfterRecB, lifecycle: 'open', problemStatus: 'unconfirmed' });
      const stillLockedA = await trySettleNowait('drill_table_a', 1);
      expect(stillLockedA.ok).toBe(false);
      expect(stillLockedA.code).toBe('ER_LOCK_NOWAIT');
      expect(stillLockedA.observedState).toBe('pending');

      // 1d. Positive control: unlock A:1, execute and read back settled, attest E-A-fail -> E-A-ok, then close -> 200
      await unlockRow(lockA);
      lockA = null;
      const okA = await trySettleNowait('drill_table_a', 1);
      expect(okA.ok).toBe(true);
      expect(okA.observedState).toBe('settled');
      const eAOk = await c.capture('order_settlement', {
        instanceId: 101, operation: 'settle table_a 1',
        target: { schema: targetDb, table: 'drill_table_a', id: 1 },
        outcome: 'committed', observedState: okA.observedState,
        observedFrom: okA.from, observedTo: okA.to,
      });

      const recA = await c.post({
        ...c.s.base, expectedVersion: verAfterRecB, kind: 'recovery',
        note: '已解锁 A:1 并复做原操作读回 settled',
        verification: {
          method: '解锁 A:1 后复做原锁定更新并独立读回 settled',
          from: okA.from, to: okA.to, evidenceIds: [eAOk],
          faultVerifications: [{ faultEvidenceIds: [eAFail], proofEvidenceIds: [eAOk], basis: 'E-A-fail 对应 A:1 行锁失败，已由 E-A-ok 验证恢复' }],
        },
      });
      expect(recA.statusCode).toBe(200);
      const verAfterRecA = recA.json().version;

      const closeA = await c.post({
        ...c.s.base, expectedVersion: verAfterRecA, kind: 'close', lifecycle: 'closed', problemStatus: 'resolved',
        verification: { method: '确认 F1 已恢复并结案', from: okA.from, to: okA.to, evidenceIds: [eAOk] },
      });
      expect(closeA.statusCode).toBe(200);
      expect(await c.state()).toMatchObject({ lifecycle: 'closed', problemStatus: 'resolved' });
      expect(await readState('drill_table_a', 1)).toBe('settled');
      const history = (await c.getFb()).json();
      expect(history.items[0].references.map((r: any) => r.id)).toEqual([eAOk]);
      expect(history.items[1].verification.faultVerifications).toEqual([
        { faultEvidenceIds: [eAFail], proofEvidenceIds: [eAOk], basis: 'E-A-fail 对应 A:1 行锁失败，已由 E-A-ok 验证恢复' },
      ]);
    } finally {
      await unlockRow(lockA);
    }
  });

  it('R9-2: two independent legacy faults F1/F2 reject partial B-only closure and succeed once F1 is also unlocked and attested', async () => {
    const c = await setupCase();
    let lockA: PoolConnection | null = null;
    let lockB: PoolConnection | null = null;
    try {
      lockA = await lockRow('drill_table_a', 1);
      lockB = await lockRow('drill_table_b', 1);
      const failA = await trySettleNowait('drill_table_a', 1);
      const failB = await trySettleNowait('drill_table_b', 1);
      expect(failA.code).toBe('ER_LOCK_NOWAIT');
      expect(failB.code).toBe('ER_LOCK_NOWAIT');
      const eAFail = await c.capture('order_settlement', failA.rawText!);
      const eBFail = await c.capture('order_settlement', failB.rawText!);
      await c.bindFacts([
        { statement: 'F1: 表 A:1 失败（旧驱动文本）', evidenceIds: [eAFail] },
        { statement: 'F2: 表 B:1 失败（旧驱动文本）', evidenceIds: [eBFail] },
      ]);

      // Unlock ONLY B:1; A:1 stays locked
      await unlockRow(lockB);
      lockB = null;
      const okB = await trySettleNowait('drill_table_b', 1);
      expect(okB.ok).toBe(true);
      expect(okB.observedState).toBe('settled');
      const eBOk = await c.capture('order_settlement', {
        instanceId: 101, operation: 'settle table_b 1',
        target: { schema: targetDb, table: 'drill_table_b', id: 1 },
        outcome: 'committed', observedState: okB.observedState,
        observedFrom: okB.from, observedTo: okB.to,
      });

      // Verify ONLY F2 (E-B-fail -> E-B-ok)
      const recB = await c.post({
        ...c.s.base, kind: 'recovery',
        note: '仅核验 B:1 恢复，A:1 仍待处理',
        verification: {
          method: '解锁 B:1 并复做原操作读回 settled',
          from: okB.from, to: okB.to, evidenceIds: [eBOk],
          faultVerifications: [{ faultEvidenceIds: [eBFail], proofEvidenceIds: [eBOk], basis: 'E-B-ok 仅覆盖 F2 (B:1)' }],
        },
      });
      expect(recB.statusCode).toBe(200);
      const verAfterRecB = recB.json().version;

      // Negative: closing whole investigation with only E-B-ok MUST return 400 and retain B's record
      const partialClose = await c.post({
        ...c.s.base, expectedVersion: verAfterRecB, kind: 'close', lifecycle: 'closed', problemStatus: 'resolved',
        verification: { method: '仅用 B:1 关闭整案', from: okB.from, to: okB.to, evidenceIds: [eBOk] },
      });
      expect(partialClose.statusCode).toBe(400);
      expect(partialClose.json().error).toBe('INVESTIGATION_INPUT_INVALID');
      expect(partialClose.json().detail).toContain(eAFail);
      expect(await c.state()).toMatchObject({ version: verAfterRecB, lifecycle: 'open', problemStatus: 'unconfirmed' });
      const stillLockedA = await trySettleNowait('drill_table_a', 1);
      expect(stillLockedA.ok).toBe(false);
      expect(stillLockedA.code).toBe('ER_LOCK_NOWAIT');
      expect(stillLockedA.observedState).toBe('pending');
      expect((await c.getFb()).json().items).toHaveLength(1);

      // Negative: attempting to close by separately attaching E-B-ok to E-A-fail without same-fault correlation & basis MUST return 400
      const reuseCheat = await c.post({
        ...c.s.base, expectedVersion: verAfterRecB, kind: 'close', lifecycle: 'closed', problemStatus: 'resolved',
        verification: {
          method: '试图复用 E-B-ok 覆盖 F1',
          from: okB.from, to: okB.to, evidenceIds: [eBOk],
          faultVerifications: [{ faultEvidenceIds: [eAFail], proofEvidenceIds: [eBOk] }],
        },
      });
      expect(reuseCheat.statusCode).toBe(400);
      expect(await c.state()).toMatchObject({ version: verAfterRecB, lifecycle: 'open', problemStatus: 'unconfirmed' });

      // Positive: unlock A:1, settle and read back, attest F1, then close with both [E-A-ok, E-B-ok]
      await unlockRow(lockA);
      lockA = null;
      const okA = await trySettleNowait('drill_table_a', 1);
      expect(okA.ok).toBe(true);
      expect(okA.observedState).toBe('settled');
      const eAOk = await c.capture('order_settlement', {
        instanceId: 101, operation: 'settle table_a 1',
        target: { schema: targetDb, table: 'drill_table_a', id: 1 },
        outcome: 'committed', observedState: okA.observedState,
        observedFrom: okA.from, observedTo: okA.to,
      });

      const recA = await c.post({
        ...c.s.base, expectedVersion: verAfterRecB, kind: 'recovery',
        note: '补齐 F1 (A:1) 解锁复测',
        verification: {
          method: '解锁 A:1 并复做原操作读回 settled',
          from: okA.from, to: okA.to, evidenceIds: [eAOk],
          faultVerifications: [{ faultEvidenceIds: [eAFail], proofEvidenceIds: [eAOk], basis: 'E-A-ok 覆盖 F1 (A:1)' }],
        },
      });
      expect(recA.statusCode).toBe(200);
      const verAfterRecA = recA.json().version;

      const fullClose = await c.post({
        ...c.s.base, expectedVersion: verAfterRecA, kind: 'close', lifecycle: 'closed', problemStatus: 'resolved',
        verification: { method: 'F1 与 F2 均已完成授权复测', from: okA.from, to: okA.to, evidenceIds: [eAOk, eBOk] },
      });
      expect(fullClose.statusCode).toBe(200);
      expect(await c.state()).toMatchObject({ lifecycle: 'closed', problemStatus: 'resolved' });
      expect(await readState('drill_table_a', 1)).toBe('settled');
      expect(await readState('drill_table_b', 1)).toBe('settled');
      const closedRecord = (await c.getFb()).json().items[0];
      expect(closedRecord.references.map((r: any) => r.id).sort()).toEqual([eAOk, eBOk].sort());
    } finally {
      await unlockRow(lockA);
      await unlockRow(lockB);
    }
  });

  it('R9-3: single fault citing both legacy text and structured failure closes cleanly with explicit same-fault correlation', async () => {
    const c = await setupCase();
    let lockA: PoolConnection | null = null;
    try {
      lockA = await lockRow('drill_table_a', 1);
      const fail1 = await trySettleNowait('drill_table_a', 1);
      const fail2 = await trySettleNowait('drill_table_a', 1);
      expect(fail1.code).toBe('ER_LOCK_NOWAIT');
      expect(fail2.code).toBe('ER_LOCK_NOWAIT');
      const eAFailText = await c.capture('order_settlement', fail1.rawText!);
      const eAFailStructured = await c.capture('order_settlement', {
        instanceId: 101, operation: 'settle table_a 1',
        target: { schema: targetDb, table: 'drill_table_a', id: 1 },
        outcome: 'ER_LOCK_NOWAIT', observedState: 'pending',
        observedFrom: fail2.from, observedTo: fail2.to,
      });
      await c.bindFacts([{
        statement: 'F1: 表 A:1 因同一把行锁两次结算失败（含旧文本与结构化双回执）',
        evidenceIds: [eAFailText, eAFailStructured],
      }]);

      await unlockRow(lockA);
      lockA = null;
      const okA = await trySettleNowait('drill_table_a', 1);
      expect(okA.ok).toBe(true);
      expect(okA.observedState).toBe('settled');
      const eAOk = await c.capture('order_settlement', {
        instanceId: 101, operation: 'settle table_a 1',
        target: { schema: targetDb, table: 'drill_table_a', id: 1 },
        outcome: 'committed', observedState: okA.observedState,
        observedFrom: okA.from, observedTo: okA.to,
      });

      // Negative 3a: without explicit co-fault basis, grouping two failure receipts is rejected (400)
      const missingBasis = await c.post({
        ...c.s.base, kind: 'recovery',
        verification: {
          method: '缺少同故障关联依据',
          from: okA.from, to: okA.to, evidenceIds: [eAOk],
          faultVerifications: [{ faultEvidenceIds: [eAFailText, eAFailStructured], proofEvidenceIds: [eAOk] }],
        },
      });
      expect(missingBasis.statusCode).toBe(400);

      // Negative 3b: linking only the text failure without co-listing the structured failure that shares E-A-ok rejects on close (400)
      const unlinkedClose = await c.post({
        ...c.s.base, kind: 'close', lifecycle: 'closed', problemStatus: 'resolved',
        verification: {
          method: '未声明双失败回执同属 F1',
          from: okA.from, to: okA.to, evidenceIds: [eAOk],
          faultVerifications: [{ faultEvidenceIds: [eAFailText], proofEvidenceIds: [eAOk] }],
        },
      });
      expect(unlinkedClose.statusCode).toBe(400);
      expect(await c.state()).toMatchObject({ lifecycle: 'open', problemStatus: 'unconfirmed' });

      // Negative 3c: wrong table proof B:1 linked to F1 (containing structured A:1) is rejected even on recovery (400)
      const okB = await trySettleNowait('drill_table_b', 1);
      const eBOk = await c.capture('order_settlement', {
        instanceId: 101, operation: 'settle table_b 1',
        target: { schema: targetDb, table: 'drill_table_b', id: 1 },
        outcome: 'committed', observedState: okB.observedState,
        observedFrom: okB.from, observedTo: okB.to,
      });
      const wrongProofLink = await c.post({
        ...c.s.base, kind: 'recovery',
        verification: {
          method: '用错误表 B:1 关联 A:1 双回执',
          from: okB.from, to: okB.to, evidenceIds: [eBOk],
          faultVerifications: [{ faultEvidenceIds: [eAFailText, eAFailStructured], proofEvidenceIds: [eBOk], basis: '错误关联' }],
        },
      });
      expect(wrongProofLink.statusCode).toBe(400);

      // Positive: explicit same-fault correlation of both failure receipts to E-A-ok -> recovery 200 & close 200
      const basis = '两次失败均发生在同一事务锁住 A:1 时执行 settle table_a 1，解锁后由 E-A-ok 复测并独立读回 settled';
      const rec = await c.post({
        ...c.s.base, kind: 'recovery',
        note: '确认两份历史失败回执同属 F1 且已由 E-A-ok 验证恢复',
        verification: {
          method: '解锁 A:1 后复做原操作并读回 settled',
          from: okA.from, to: okA.to, evidenceIds: [eAOk],
          faultVerifications: [{ faultEvidenceIds: [eAFailText, eAFailStructured], proofEvidenceIds: [eAOk], basis }],
        },
      });
      expect(rec.statusCode).toBe(200);
      const close = await c.post({
        ...c.s.base, expectedVersion: rec.json().version, kind: 'close', lifecycle: 'closed', problemStatus: 'resolved',
        verification: { method: 'F1 恢复确认结案', from: okA.from, to: okA.to, evidenceIds: [eAOk] },
      });
      expect(close.statusCode).toBe(200);
      expect(await c.state()).toMatchObject({ lifecycle: 'closed', problemStatus: 'resolved' });
      expect(await readState('drill_table_a', 1)).toBe('settled');

      const history = (await c.getFb()).json();
      expect(history.items[0].references.map((r: any) => r.id)).toEqual([eAOk]);
      expect(history.items[1].verification.faultVerifications).toEqual([
        { faultEvidenceIds: [eAFailText, eAFailStructured], proofEvidenceIds: [eAOk], basis },
      ]);
      const results = await f.results.list(f.owner, c.s.inv.id);
      expect(results.items[0].result.facts[0].evidenceIds).toEqual([eAFailText, eAFailStructured]);
    } finally {
      await unlockRow(lockA);
    }
  });

  it('preserves unconfirmed closure exit, >200 evidence history, cross-instance, case/leading-space PK, reopen/counter invalidation, permissions, version conflicts, and idempotency', async () => {
    const from = new Date(Date.now() - 30_000).toISOString();
    const to = new Date(Date.now() - 1000).toISOString();

    // 1. Authorized member can close an unverified legacy fault as closed/unconfirmed while preserving raw evidence
    {
      const c = await setupCase();
      const eFail = await c.capture('order_settlement', LEGACY_LOCK_TEXT);
      await c.bindFacts([{ statement: '旧驱动文本失败', evidenceIds: [eFail] }]);
      const viewerClose = await c.post({
        ...c.s.base, kind: 'close', lifecycle: 'closed', problemStatus: 'unconfirmed',
      }, f.tokens.viewer);
      expect(viewerClose.statusCode).toBe(403);
      const unconfirmedClose = await c.post({
        ...c.s.base, kind: 'close', lifecycle: 'closed', problemStatus: 'unconfirmed',
        note: '旧回执缺少目标且未复测，按未验证恢复结案',
      });
      expect(unconfirmedClose.statusCode).toBe(200);
      expect(await c.state()).toMatchObject({ lifecycle: 'closed', problemStatus: 'unconfirmed' });
      const results = await f.results.list(f.owner, c.s.inv.id);
      expect(results.items[0].result.facts[0].evidenceIds).toEqual([eFail]);
    }

    // 2. Passive metric cannot be linked in faultVerifications even on recovery; version conflict & idempotent retry work with faultVerifications
    {
      const c = await setupCase();
      const eFail = await c.capture('order_settlement', LEGACY_LOCK_TEXT);
      await c.bindFacts([{ statement: '旧驱动文本失败', evidenceIds: [eFail] }]);
      const ePassive = await c.capture('query_metrics', { observedFrom: from, observedTo: to, metric: 'mysql.locks', value: 0 });
      const badMetricLink = await c.post({
        ...c.s.base, kind: 'recovery',
        verification: {
          method: '被动指标', from, to, evidenceIds: [ePassive],
          faultVerifications: [{ faultEvidenceIds: [eFail], proofEvidenceIds: [ePassive] }],
        },
      });
      expect(badMetricLink.statusCode).toBe(400);

      const eOk = await c.capture('order_settlement', {
        instanceId: 101, operation: 'settle table_a 1', target: { table: 'drill_table_a', id: 1 },
        outcome: 'committed', observedState: 'settled', observedFrom: from, observedTo: to,
      });
      const idemKey = randomUUID();
      const payload = {
        ...c.s.base, kind: 'recovery',
        verification: {
          method: '幂等核验', from, to, evidenceIds: [eOk],
          faultVerifications: [{ faultEvidenceIds: [eFail], proofEvidenceIds: [eOk], basis: '核验 A:1' }],
        },
      };
      const first = await c.post(payload, f.tokens.operator, idemKey);
      const replay = await c.post(payload, f.tokens.operator, idemKey);
      expect(first.statusCode).toBe(200);
      expect(replay.statusCode).toBe(200);
      expect(replay.json().id).toBe(first.json().id);
      const mismatch = await c.post({ ...payload, note: 'changed' }, f.tokens.operator, idemKey);
      expect(mismatch.statusCode).toBe(409);
      expect(mismatch.json().error).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
      const staleVersion = await c.post({ ...payload, expectedVersion: c.s.base.expectedVersion }, f.tokens.operator, randomUUID());
      expect(staleVersion.statusCode).toBe(409);
      expect(staleVersion.json().error).toBe('VERSION_CONFLICT');
    }

    // 3. Reopen invalidates prior faultVerifications (including back-to-back); counter-rating invalidates prior recovery links
    {
      const c = await setupCase();
      const eFail = await c.capture('order_settlement', LEGACY_LOCK_TEXT);
      await c.bindFacts([{ statement: '旧驱动文本失败', evidenceIds: [eFail] }]);
      const eOk1 = await c.capture('order_settlement', {
        instanceId: 101, operation: 'settle table_a 1', target: { table: 'drill_table_a', id: 1 },
        outcome: 'committed', observedState: 'settled', observedFrom: from, observedTo: to,
      });
      const rec1 = await c.post({
        ...c.s.base, kind: 'recovery',
        verification: {
          method: '首轮核验', from, to, evidenceIds: [eOk1],
          faultVerifications: [{ faultEvidenceIds: [eFail], proofEvidenceIds: [eOk1] }],
        },
      });
      expect(rec1.statusCode).toBe(200);
      const close1 = await c.post({
        ...c.s.base, expectedVersion: rec1.json().version, kind: 'close', lifecycle: 'closed', problemStatus: 'resolved',
        verification: { method: '首轮关单', from, to, evidenceIds: [eOk1] },
      });
      expect(close1.statusCode).toBe(200);
      const store = new MysqlInvestigationStore(() => f.pool, f.authorization.forActor(f.owner));
      const reopened = await store.patch({ kind: 'user', id: 101 }, c.s.inv.id, { expectedVersion: close1.json().version, lifecycle: 'open' });
      // Pre-reopen proof & window must be rejected with 409 VERSION_CONFLICT
      const stalePreReopenClose = await c.post({
        ...c.s.base, expectedVersion: reopened.version, kind: 'close', lifecycle: 'closed', problemStatus: 'resolved',
        verification: { method: '重开后复用旧验证', from, to, evidenceIds: [eOk1] },
      });
      expect(stalePreReopenClose.statusCode).toBe(409);
      expect(stalePreReopenClose.json().error).toBe('VERSION_CONFLICT');

      // Wait briefly so post-reopen observation window is strictly after reopen occurred_at (MySQL ms clock)
      await new Promise(resolve => setTimeout(resolve, 25));
      const postFrom = new Date(Date.now() - 10).toISOString();
      const postTo = new Date(Date.now() - 1).toISOString();
      const eOk2 = await c.capture('order_settlement', {
        instanceId: 101, operation: 'settle table_a 1', target: { table: 'drill_table_a', id: 1 },
        outcome: 'committed', observedState: 'settled', observedFrom: postFrom, observedTo: postTo,
      });
      // Old pre-reopen recovery link cannot justify close after reopen -> 400 (missing post-reopen link for eFail)
      const closeWithoutNewLink = await c.post({
        ...c.s.base, expectedVersion: reopened.version, kind: 'close', lifecycle: 'closed', problemStatus: 'resolved',
        verification: { method: '重开后未重新关联', from: postFrom, to: postTo, evidenceIds: [eOk2] },
      });
      expect(closeWithoutNewLink.statusCode).toBe(400);
      // Counter-rating invalidates prior recovery attestation and blocks passive-metric override
      const rec2 = await c.post({
        ...c.s.base, expectedVersion: reopened.version, kind: 'recovery',
        verification: {
          method: '重开后核验', from: postFrom, to: postTo, evidenceIds: [eOk2],
          faultVerifications: [{ faultEvidenceIds: [eFail], proofEvidenceIds: [eOk2] }],
        },
      });
      expect(rec2.statusCode).toBe(200);
      const counter = await c.post({
        ...c.s.base, expectedVersion: rec2.json().version, kind: 'rating', rating: 'incorrect', note: '问题复发',
      });
      expect(counter.statusCode).toBe(200);
      await new Promise(resolve => setTimeout(resolve, 20));
      const passiveAfterCounter = await c.capture('query_metrics', { observedFrom: postFrom, observedTo: postTo, metric: 'cpu', value: 10 });
      const closeAfterCounter = await c.post({
        ...c.s.base, expectedVersion: counter.json().version, kind: 'close', lifecycle: 'closed', problemStatus: 'resolved',
        verification: { method: '旧核验加被动指标绕过反证', from: postFrom, to: postTo, evidenceIds: [eOk2, passiveAfterCounter] },
      });
      expect([400, 409]).toContain(closeAfterCounter.statusCode);
    }

    // 4. Structured controls: >200 evidence history with late failure, cross-instance, case-sensitive & leading-space PK (object + string targets)
    {
      const c = await setupCase();
      const [sampleEv] = await f.rows('SELECT expires_at FROM investigation_evidence WHERE investigation_id=? LIMIT 1', [c.s.inv.id]);
      const dummyEvidence = Array.from({ length: 210 }, (_, i) => {
        const dummyId = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
        return [dummyId, c.s.inv.id, c.s.binding.requestId, c.s.binding.runId, Buffer.from(`dummy:${i}`),
          `h${i}`, `c${i}`, JSON.stringify({ source: `tool:dummy-${i}`, toolName: 'query_metrics', summary: 'ok', resources: [{ type: 'instance', id: 101 }, { type: 'instance', id: 102 }] }),
          JSON.stringify({ metric: 'cpu', value: i }), sampleEv.expires_at];
      });
      await f.rows(
        `INSERT INTO investigation_evidence (id, investigation_id, request_id, run_id, source_key, payload_hash, content_hash, metadata_json, raw_json, expires_at)
         VALUES ?`, [dummyEvidence],
      );
      const lateFailId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
      await f.rows(
        `INSERT INTO investigation_evidence (id, investigation_id, request_id, run_id, source_key, payload_hash, content_hash, metadata_json, raw_json, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [lateFailId, c.s.inv.id, c.s.binding.requestId, c.s.binding.runId, Buffer.from('canonical-tool:late-pk'),
          'h-late', 'c-late', JSON.stringify({ source: 'tool:late-pk', toolName: 'order_settlement', summary: 'failed', resources: [{ type: 'instance', id: 101 }, { type: 'instance', id: 102 }] }),
          JSON.stringify({ instanceId: 101, operation: 'settle order', target: 'key_review.orders:B17', outcome: 'ER_LOCK_NOWAIT', observedFrom: from, observedTo: to }),
          sampleEv.expires_at],
      );
      await c.bindFacts([{ statement: '长历史靠后的主键失败', evidenceIds: [lateFailId] }]);

      const wrongInst = await c.capture('order_settlement', { instanceId: 102, operation: 'settle order', target: 'key_review.orders:B17', outcome: 'committed', observedFrom: from, observedTo: to });
      const wrongCase = await c.capture('order_settlement', { instanceId: 101, operation: 'settle order', target: 'key_review.orders:b17', outcome: 'committed', observedFrom: from, observedTo: to });
      const leadingSpace = await c.capture('order_settlement', { instanceId: 101, operation: 'settle order', target: 'key_review.orders: B17', outcome: 'committed', observedFrom: from, observedTo: to });
      for (const badProof of [wrongInst, wrongCase, leadingSpace]) {
        const res = await c.post({
          ...c.s.base, kind: 'close', lifecycle: 'closed', problemStatus: 'resolved',
          verification: { method: 'wrong structured target', from, to, evidenceIds: [badProof] },
        });
        expect(res.statusCode).toBe(400);
      }
      const exactMatch = await c.capture('order_settlement', { instanceId: 101, operation: 'settle order', target: { schema: 'key_review', table: 'orders', id: 'B17' }, outcome: 'committed', observedFrom: from, observedTo: to });
      const okClose = await c.post({
        ...c.s.base, kind: 'close', lifecycle: 'closed', problemStatus: 'resolved',
        verification: { method: 'exact structured match', from, to, evidenceIds: [exactMatch] },
      });
      expect(okClose.statusCode).toBe(200);
    }

    // 5. R13-3: successful receipt S-C retains failureReceipt=false after retention expiry & raw purge; direct fault link stays 400
    {
      const c = await setupCase();
      const sCId = await c.capture('order_settlement', {
        instanceId: 102,
        operation: 'settle order c',
        target: { schema: targetDb, table: 'drill_table_b', id: 1 },
        outcome: 'committed',
        observedState: 'settled',
        observedFrom: from,
        observedTo: to,
      });
      await c.bindFacts([{ statement: '表 B 行 1 正常已提交', evidenceIds: [sCId] }]);

      const beforeExp = await f.evidence.get(f.owner, c.s.inv.id, sCId, false);
      expect(beforeExp.status).toBe('available');
      expect(beforeExp.failureReceipt).toBe(false);

      await f.rows('UPDATE investigation_evidence SET expires_at=DATE_SUB(NOW(3), INTERVAL 1 DAY) WHERE id=?', [sCId]);
      const afterExp = await f.evidence.get(f.owner, c.s.inv.id, sCId, false);
      expect(afterExp.status).toBe('expired');
      expect(afterExp.expiryReason).toBe('RETENTION_EXPIRED');
      expect(afterExp.failureReceipt).toBe(false);
      const rawView = await f.evidence.get(f.owner, c.s.inv.id, sCId, true);
      expect(rawView.status).toBe('expired');
      expect(rawView.failureReceipt).toBe(false);
      expect(rawView.raw).toBeUndefined();
      const [dbEv] = await f.rows('SELECT raw_json, expired_at FROM investigation_evidence WHERE id=?', [sCId]);
      expect(dbEv.raw_json).toBeNull();
      expect(dbEv.expired_at).not.toBeNull();

      const pA = await c.capture('order_settlement', {
        instanceId: 101,
        operation: 'settle order a',
        target: { schema: targetDb, table: 'drill_table_a', id: 1 },
        outcome: 'committed',
        observedState: 'settled',
        observedFrom: from,
        observedTo: to,
      });
      const cheatExpiredFault = await c.post({
        ...c.s.base,
        kind: 'recovery',
        verification: {
          method: '尝试把已过期的成功回执 S-C 当作原失败',
          from,
          to,
          evidenceIds: [pA],
          faultVerifications: [{ faultEvidenceIds: [sCId], proofEvidenceIds: [pA], basis: '错误把成功回执当失败' }],
        },
      });
      expect(cheatExpiredFault.statusCode).toBe(400);
    }
  });
  it.each(['none', 'metadata', 'target', 'collection', 'raw before purge'] as const)(
    '#1122: an expired legacy endpoint needs exact provenance from %s before restored closure', async provenance => {
      const c = await setupCase();
      const from = new Date(Date.now() - 10_000).toISOString();
      const to = new Date(Date.now() - 1000).toISOString();
      const trimmedEndpoint = 'https://service.invalid/status/export';
      const exactEndpoint = `${trimmedEndpoint}/`;
      const receipt = { instanceId: 101, operation: 'export archive', observedFrom: from, observedTo: to };
      const failed = await c.capture('archive_export', {
        ...receipt, endpoint: exactEndpoint, outcome: 'failed',
      });
      await c.bindFacts([{ statement: '原导出检查失败', evidenceIds: [failed] }]);
      await f.rows(`UPDATE investigation_evidence
        SET metadata_json=JSON_REMOVE(JSON_SET(metadata_json, '$.faultIdentity.endpoint', ?), '$.faultIdentity.endpointExact'),
            expires_at=DATE_SUB(NOW(3), INTERVAL 1 DAY)
        WHERE id=?`, [trimmedEndpoint, failed]);
      if (provenance === 'metadata' || provenance === 'target') {
        const field = provenance === 'metadata' ? '$.endpoint' : '$.faultIdentity.targetKey';
        await f.rows('UPDATE investigation_evidence SET metadata_json=JSON_SET(metadata_json, ?, ?) WHERE id=?',
          [field, exactEndpoint, failed]);
      }
      if (provenance === 'collection') {
        const sibling = await c.capture('archive_export', { ...receipt, endpoint: exactEndpoint, outcome: 'failed' });
        await f.rows("UPDATE investigation_evidence SET metadata_json=JSON_SET(metadata_json, '$.collectionId', ?) WHERE id IN (?,?)",
          [randomUUID(), failed, sibling]);
      }
      if (provenance === 'raw before purge') await f.evidence.get(f.owner, c.s.inv.id, failed, true);
      else await f.rows('UPDATE investigation_evidence SET raw_json=NULL, expired_at=NOW(3) WHERE id=?', [failed]);

      const close = (evidenceId: string) => c.post({
        ...c.s.base, kind: 'close', lifecycle: 'closed', problemStatus: 'resolved',
        verification: { method: '复做原导出检查', from, to, evidenceIds: [evidenceId] },
      });
      const differentPath = await c.capture('archive_export', { ...receipt, endpoint: trimmedEndpoint, outcome: 'succeeded' });
      const mismatched = await close(differentPath);
      expect(mismatched.statusCode, mismatched.body).toBe(400);
      expect(mismatched.json().detail).toContain(failed);
      expect(await c.state()).toMatchObject({ lifecycle: 'open', problemStatus: 'unconfirmed' });

      const matchingPath = await c.capture('archive_export', { ...receipt,
        ...(provenance === 'target' ? { target: exactEndpoint } : {}), endpoint: exactEndpoint, outcome: 'succeeded' });
      const matched = await close(matchingPath);
      expect(matched.statusCode, matched.body).toBe(provenance === 'none' ? 400 : 200);
      if (provenance === 'none') {
        const manual = await c.post({ ...c.s.base, kind: 'close', lifecycle: 'closed', problemStatus: 'unconfirmed' });
        expect(manual.statusCode, manual.body).toBe(200);
        expect(await c.state()).toMatchObject({ lifecycle: 'closed', problemStatus: 'unconfirmed' });
      } else {
        expect(await c.state()).toMatchObject({ lifecycle: 'closed', problemStatus: 'resolved' });
      }
    },
  );
  it('R14-1: expired original fault retains failureReceipt and faultIdentity across read-triggered and background purge', async () => {
    const runExpiredFaultFlow = async (purgeMode: 'get_raw_read' | 'purge_expired') => {
      const from = new Date(Date.now() - 120_000).toISOString();
      const created = await f.bridge.create(
        f.owner,
        {
          idempotencyKey: randomUUID(),
          title: `R14-1 过期原失败保留核验 (${purgeMode})`,
          goal: '验证原失败到期清理原文后仍保留待核验故障身份',
          profileId: 'ops',
          profileVersion: 1,
          resources: [{ type: 'instance', id: 101, role: 'primary' }],
          context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } },
        },
        { message: '执行 A/B 行事务操作并锁定', idempotencyKey: randomUUID() },
      );
      const inv = created.investigation;
      const reqId = created.acceptance!.requestId;
      await f.rows("INSERT IGNORE INTO investigation_members (investigation_id,user_id,role,granted_by) VALUES (?,103,'operator',101)", [inv.id]);
      const [reqRow] = await f.rows('SELECT message_id FROM investigation_requests WHERE id=?', [reqId]);
      const { run } = await new AgentRunService(() => f.pool as never).claim(f.owner.userId, inv.sessionId, reqRow.message_id, `investigation:${reqId}`);
      const binding = { investigationId: inv.id, requestId: reqId, runId: run.id };

      const cap = async (toolName: string, raw: Record<string, unknown>) => {
        const callId = randomUUID();
        const ev = await f.evidence.put(f.owner, binding, `canonical-tool:${callId}`, {
          source: `tool:${callId}`,
          toolName,
          summary: '事务操作回执',
          resources: [{ type: 'instance', id: 101 }],
          observedFrom: String(raw.observedFrom ?? from),
          observedTo: String(raw.observedTo ?? new Date(Date.now() - 10).toISOString()),
          collectedAt: new Date(Date.now() - 5).toISOString(),
          raw,
        });
        return ev.id;
      };

      const post = (body: Record<string, unknown>, idempotencyKey = randomUUID()) =>
        f.app.inject({
          method: 'POST',
          url: `/api/investigations/${inv.id}/feedback`,
          headers: { authorization: `Bearer ${f.tokens.operator}`, 'idempotency-key': idempotencyKey },
          payload: body,
        });

      const lockA = await lockRow('drill_table_a', 1);
      const lockB = await lockRow('drill_table_b', 1);
      let failAId = '';
      let failBId = '';
      let resId = '';
      let resVersion = 1;
      try {
        const tryA = await trySettleNowait('drill_table_a', 1);
        const tryB = await trySettleNowait('drill_table_b', 1);
        expect(tryA.ok).toBe(false);
        expect(tryB.ok).toBe(false);
        expect(tryA.observedState).toBe('pending');
        expect(tryB.observedState).toBe('pending');

        failAId = await cap('order_settlement', {
          instanceId: 101,
          operation: 'settle order row',
          target: { schema: targetDb, table: 'drill_table_a', id: 1 },
          outcome: tryA.code,
          observedState: tryA.observedState,
          observedFrom: tryA.from,
          observedTo: tryA.to,
        });
        failBId = await cap('order_settlement', {
          instanceId: 101,
          operation: 'settle order row',
          target: { schema: targetDb, table: 'drill_table_b', id: 1 },
          outcome: tryB.code,
          observedState: tryB.observedState,
          observedFrom: tryB.from,
          observedTo: tryB.to,
        });
        const savedRes = await f.results.put(f.owner, binding, randomUUID(), 0, {
          schemaVersion: 2,
          subject: { kind: 'resource', resource: { type: 'instance', id: 101 } },
          summary: 'V2 并列引用 A 与 B 两项独立故障',
          facts: [
            { statement: '表 A 主键 1 锁定失败', evidenceIds: [failAId] },
            { statement: '表 B 主键 1 锁定失败', evidenceIds: [failBId] },
          ],
          hypotheses: [], claims: [], rootCauseVerification: { status: 'unverified' },
          unresolvedQuestions: [], recommendations: [], problemStatus: 'unconfirmed',
          provenance: { modelVersion: 'synthetic', promptVersion: 'synthetic', toolVersions: {}, runtimeRunId: run.id, usageStatus: 'unavailable' },
          createdAt: new Date().toISOString(),
        });
        resId = savedRes.id;
        resVersion = savedRes.version;
        await f.rows("UPDATE agent_runs SET state='completed',finished_at=NOW() WHERE id=?", [run.id]);
        await f.rows('UPDATE investigations SET active_request_id=NULL WHERE id=?', [inv.id]);

        // Unlock A and capture settled proof P-A; keep B locked & pending
        await unlockRow(lockA);
        const okA = await trySettleNowait('drill_table_a', 1);
        expect(okA.ok).toBe(true);
        expect(await readState('drill_table_a', 1)).toBe('settled');
        const proofAId = await cap('order_settlement', {
          instanceId: 101,
          operation: 'settle order row',
          target: { schema: targetDb, table: 'drill_table_a', id: 1 },
          outcome: 'committed',
          observedState: okA.observedState,
          observedFrom: okA.from,
          observedTo: okA.to,
        });

        const basePayload = {
          resultId: resId,
          resultVersion: resVersion,
          expectedVersion: inv.version,
          kind: 'close',
          lifecycle: 'closed',
          problemStatus: 'resolved',
          note: '仅附 A 的成功复测尝试关闭 V2',
          verification: {
            method: '核验表 A 解锁并提交 settled',
            from: okA.from,
            to: okA.to,
            evidenceIds: [proofAId],
          },
        };
        const beforeExpClose = await post(basePayload);
        expect(beforeExpClose.statusCode).toBe(400);
        expect(beforeExpClose.json().detail).toContain(failBId);

        // Expire ONLY E-B and trigger purge
        await f.rows('UPDATE investigation_evidence SET expires_at=DATE_SUB(NOW(3), INTERVAL 1 DAY) WHERE id=?', [failBId]);
        if (purgeMode === 'get_raw_read') {
          const tombstone = await f.evidence.get(f.owner, inv.id, failBId, true);
          expect(tombstone.status).toBe('expired');
          expect(tombstone.expiryReason).toBe('RETENTION_EXPIRED');
          expect(tombstone.failureReceipt).toBe(true);
        } else {
          const purged = await f.evidence.purgeExpired(200);
          expect(purged).toBeGreaterThanOrEqual(1);
          const catalog = await f.evidence.get(f.owner, inv.id, failBId, false);
          expect(catalog.status).toBe('expired');
          expect(catalog.failureReceipt).toBe(true);
        }

        const [evBRow] = await f.rows('SELECT raw_json, expired_at, JSON_EXTRACT(metadata_json, "$.failureReceipt") AS failure_flag FROM investigation_evidence WHERE id=?', [failBId]);
        expect(evBRow.raw_json).toBeNull();
        expect(evBRow.expired_at).not.toBeNull();
        expect(Boolean(evBRow.failure_flag)).toBe(true);
        expect((await f.evidence.get(f.owner, inv.id, failAId, false)).status).toBe('available');
        expect((await f.evidence.get(f.owner, inv.id, proofAId, false)).status).toBe('available');

        // Re-submitting identical close body with a new idempotency key MUST still return 400 naming failBId!
        const afterExpClose = await post(basePayload);
        expect(afterExpClose.statusCode).toBe(400);
        expect(afterExpClose.json().detail).toContain(failBId);
        expect((await f.rows('SELECT version, lifecycle, problem_status FROM investigations WHERE id=?', [inv.id]))[0])
          .toMatchObject({ version: inv.version, lifecycle: 'open', problem_status: 'unconfirmed' });
        expect((await f.feedback.list(f.owner, inv.id)).items).toHaveLength(0);

        // Negative retry on B while still locked: ER_LOCK_NOWAIT & pending
        const stillLockedB = await trySettleNowait('drill_table_b', 1);
        expect(stillLockedB.ok).toBe(false);
        expect(stillLockedB.observedState).toBe('pending');

        // Cheating link trying to pass expired E-B via P-A alone or merged -> MUST return 400!
        const cheatLink = await post({
          ...basePayload,
          verification: {
            ...basePayload.verification,
            faultVerifications: [{ faultEvidenceIds: [failAId, failBId], proofEvidenceIds: [proofAId], basis: '试图用 P-A 强行覆盖过期 E-B' }],
          },
        });
        expect(cheatLink.statusCode).toBe(400);

        // Now unlock B, settle, capture fresh P-B -> close with [P-A, P-B] -> 200 closed/resolved!
        await unlockRow(lockB);
        const okB = await trySettleNowait('drill_table_b', 1);
        expect(okB.ok).toBe(true);
        expect(await readState('drill_table_b', 1)).toBe('settled');
        const proofBId = await cap('order_settlement', {
          instanceId: 101,
          operation: 'settle order row',
          target: { schema: targetDb, table: 'drill_table_b', id: 1 },
          outcome: 'committed',
          observedState: okB.observedState,
          observedFrom: okB.from,
          observedTo: okB.to,
        });
        const closeBoth = await post({
          ...basePayload,
          note: 'A、B 均已真实恢复后关单',
          verification: {
            method: '分别取得表 A 与表 B 的 settled 复测',
            from: okB.from,
            to: okB.to,
            evidenceIds: [proofAId, proofBId],
          },
        });
        expect(closeBoth.statusCode, closeBoth.body).toBe(200);
        expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [inv.id]))[0])
          .toMatchObject({ lifecycle: 'closed', problem_status: 'resolved' });
      } finally {
        await unlockRow(lockA).catch(() => {});
        await unlockRow(lockB).catch(() => {});
      }
    };

    await runExpiredFaultFlow('get_raw_read');
    await targetPool.query('DELETE FROM drill_table_a');
    await targetPool.query('DELETE FROM drill_table_b');
    await targetPool.query("INSERT INTO drill_table_a (id, state) VALUES (1, 'pending')");
    await targetPool.query("INSERT INTO drill_table_b (id, state) VALUES (1, 'pending')");
    await runExpiredFaultFlow('purge_expired');
  }, 30_000);
});
