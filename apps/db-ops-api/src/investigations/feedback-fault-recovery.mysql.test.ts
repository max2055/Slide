import { randomUUID } from 'node:crypto';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { beforeAll, afterAll, beforeEach, describe, it, expect } from 'vitest';
import { createMysqlTestSchema, type MysqlTestSchema } from '../../tests/helpers/index.js';
import { startFeedbackFixture } from './feedback-test-fixture.js';
import { MysqlInvestigationStore } from './store.js';
import { AgentRunService } from '../adapter/agent-run-service.js';

const LEGACY_LOCK_TEXT = 'Error: Statement aborted because lock(s) could not be acquired immediately and NOWAIT is set.';
const port = Number(process.env.T11_TEST_MYSQL_PORT);
type DrillTable = 'drill_table_a' | 'drill_table_b';

describe.skipIf(!port)('R9 fault-linked recovery verification real MySQL/JWT/HTTP', () => {
  let f: Awaited<ReturnType<typeof startFeedbackFixture>>;
  let target: MysqlTestSchema;

  const resetDrillTables = async () => {
    await target.clearTables(['drill_table_a', 'drill_table_b']);
    await target.pool.query("INSERT INTO drill_table_a (id, state) VALUES (1, 'pending')");
    await target.pool.query("INSERT INTO drill_table_b (id, state) VALUES (1, 'pending')");
  };

  beforeAll(async () => {
    f = await startFeedbackFixture(port);
    target = await createMysqlTestSchema({
      port, prefix: 't11_r9_target', password: process.env.T11_TEST_MYSQL_PASSWORD ?? '', schemaMode: 'none',
    });
    for (const table of ['drill_table_a', 'drill_table_b']) {
      await target.pool.query(`CREATE TABLE ${table} (id INT PRIMARY KEY, state VARCHAR(32) NOT NULL) ENGINE=InnoDB`);
    }
  }, 60_000);
  afterAll(async () => { await target?.close(); await f?.close(); });
  beforeEach(resetDrillTables);

  const lockRow = async (table: DrillTable, id = 1): Promise<PoolConnection> => {
    const holder = await target.pool.getConnection();
    await holder.beginTransaction();
    await holder.query(`SELECT id, state FROM ${table} WHERE id = ? FOR UPDATE`, [id]);
    return holder;
  };
  const unlockRow = async (holder: PoolConnection | null) => {
    if (!holder) return;
    try { await holder.rollback(); } finally { holder.release(); }
  };
  const readState = async (table: DrillTable, id = 1): Promise<string> => {
    const reader = await target.pool.getConnection();
    try {
      const [rows] = await reader.query<RowDataPacket[]>(`SELECT state FROM ${table} WHERE id = ?`, [id]);
      return String(rows[0]?.state ?? '');
    } finally { reader.release(); }
  };
  const trySettleNowait = async (table: DrillTable, id = 1) => {
    const from = new Date(Date.now() - 1000).toISOString();
    const worker = await target.pool.getConnection();
    try {
      await worker.beginTransaction();
      await worker.query(`SELECT id, state FROM ${table} WHERE id = ? FOR UPDATE NOWAIT`, [id]);
      await worker.query(`UPDATE ${table} SET state = 'settled' WHERE id = ?`, [id]);
      await worker.commit();
      return { ok: true as const, code: null, observedState: await readState(table, id), from, to: new Date(Date.now() - 10).toISOString(), rawText: null };
    } catch (error: any) {
      await worker.rollback().catch(() => {});
      return { ok: false as const, code: String(error?.code ?? 'ER_LOCK_NOWAIT'), observedState: await readState(table, id), from, to: new Date(Date.now() - 10).toISOString(), rawText: LEGACY_LOCK_TEXT };
    } finally { worker.release(); }
  };
  const settlePayload = (table: DrillTable, res: { from: string; to: string; observedState: string }, outcome = 'committed', op = `settle ${table === 'drill_table_a' ? 'table_a' : 'table_b'} 1`) => ({
    instanceId: 101, operation: op, target: { schema: target.database, table, id: 1 }, outcome, observedState: res.observedState, observedFrom: res.from, observedTo: res.to,
  });

  const setupCase = async () => {
    const s = await f.seed();
    const capture = async (toolName: string, raw: unknown, callId = randomUUID()) => {
      await f.evidence.transaction(f.owner, s.inv.id, (c: any, record: any, actor: any) =>
        f.evidence.captureToolResult(c, actor, record, s.binding, { id: callId, name: toolName, tool_call_id: callId, content: raw }));
      return (await f.rows('SELECT id FROM investigation_evidence WHERE investigation_id=? AND source_key=?', [s.inv.id, Buffer.from(`canonical-tool:${callId}`)]))[0].id as string;
    };
    const bindFacts = (facts: Array<{ statement: string; evidenceIds: string[] }>) =>
      f.rows("UPDATE investigation_results SET result_json = JSON_SET(result_json, '$.facts', CAST(? AS JSON)) WHERE id = ?", [JSON.stringify(facts), s.result.id]);
    const post = (body: Record<string, unknown>, token = f.tokens.operator, key = randomUUID()) =>
      f.app.inject({ method: 'POST', url: `/api/investigations/${s.inv.id}/feedback`, headers: { authorization: `Bearer ${token}`, 'idempotency-key': key }, payload: body });
    const postClose = (verification: Record<string, unknown>, extra: Record<string, unknown> = {}, token = f.tokens.operator, key = randomUUID()) =>
      post({ ...s.base, kind: 'close', lifecycle: 'closed', problemStatus: 'resolved', verification, ...extra }, token, key);
    const postRecovery = (verification: Record<string, unknown>, extra: Record<string, unknown> = {}, token = f.tokens.operator, key = randomUUID()) =>
      post({ ...s.base, kind: 'recovery', verification, ...extra }, token, key);
    const getFb = (token = f.tokens.operator) =>
      f.app.inject({ method: 'GET', url: `/api/investigations/${s.inv.id}/feedback`, headers: { authorization: `Bearer ${token}` } });
    const state = async () => {
      const [row] = await f.rows('SELECT version, lifecycle, problem_status FROM investigations WHERE id=?', [s.inv.id]);
      return { version: Number(row.version), lifecycle: String(row.lifecycle), problemStatus: String(row.problem_status) };
    };
    return { s, capture, bindFacts, post, postClose, postRecovery, getFb, state };
  };

  it('R9-1: verifying side table B:1 never closes legacy unidentified fault on A:1; explicit A:1 linkage closes after real unlock', async () => {
    const c = await setupCase();
    let lockA: PoolConnection | null = null;
    try {
      lockA = await lockRow('drill_table_a');
      const failA = await trySettleNowait('drill_table_a');
      expect(failA).toMatchObject({ ok: false, code: 'ER_LOCK_NOWAIT', observedState: 'pending' });
      const eAFail = await c.capture('order_settlement', failA.rawText!);
      await c.bindFacts([{ statement: 'F1: 表 A 主键 1 结算因行锁失败', evidenceIds: [eAFail] }]);

      const okB = await trySettleNowait('drill_table_b');
      expect(okB).toMatchObject({ ok: true, observedState: 'settled' });
      const eBOk = await c.capture('order_settlement', settlePayload('drill_table_b', okB));

      // 1a. Close before recovery with E-B-ok -> 400
      const closeBefore = await c.postClose({ method: '仅使用 B:1 回执关单', from: okB.from, to: okB.to, evidenceIds: [eBOk] });
      expect(closeBefore.statusCode).toBe(400);
      expect(closeBefore.json().error).toBe('INVESTIGATION_INPUT_INVALID');
      expect(await c.state()).toMatchObject({ lifecycle: 'open', problemStatus: 'unconfirmed' });

      // 1b. Bare recovery on E-B-ok -> 200, open/unconfirmed
      const recB = await c.postRecovery({ method: '核验 B:1 提交并读回 settled', from: okB.from, to: okB.to, evidenceIds: [eBOk] }, { note: '只核验 B:1 成功，A:1 的行锁仍在，尚未恢复' });
      expect(recB.statusCode).toBe(200);
      const verAfterRecB = recB.json().version;
      expect(await c.state()).toMatchObject({ version: verAfterRecB, lifecycle: 'open', problemStatus: 'unconfirmed' });

      // 1c. Close after B-only recovery -> 400 citing eAFail; A:1 still locked
      const closeAfterRecB = await c.postClose({ method: '再次仅用 B:1 申请恢复关单', from: okB.from, to: okB.to, evidenceIds: [eBOk] }, { expectedVersion: verAfterRecB });
      expect(closeAfterRecB.statusCode).toBe(400);
      expect(closeAfterRecB.json().error).toBe('INVESTIGATION_INPUT_INVALID');
      expect(closeAfterRecB.json().detail).toContain(eAFail);
      expect(await c.state()).toMatchObject({ version: verAfterRecB, lifecycle: 'open', problemStatus: 'unconfirmed' });
      expect(await trySettleNowait('drill_table_a')).toMatchObject({ ok: false, code: 'ER_LOCK_NOWAIT', observedState: 'pending' });

      // 1d. Positive control: unlock A:1, settle, attest E-A-fail -> E-A-ok, then close -> 200
      await unlockRow(lockA); lockA = null;
      const okA = await trySettleNowait('drill_table_a');
      expect(okA).toMatchObject({ ok: true, observedState: 'settled' });
      const eAOk = await c.capture('order_settlement', settlePayload('drill_table_a', okA));
      const fv = [{ faultEvidenceIds: [eAFail], proofEvidenceIds: [eAOk], basis: 'E-A-fail 对应 A:1 行锁失败，已由 E-A-ok 验证恢复' }];
      const recA = await c.postRecovery({ method: '解锁 A:1 后复做原锁定更新并独立读回 settled', from: okA.from, to: okA.to, evidenceIds: [eAOk], faultVerifications: fv }, { expectedVersion: verAfterRecB, note: '已解锁 A:1 并复做原操作读回 settled' });
      expect(recA.statusCode).toBe(200);
      const closeA = await c.postClose({ method: '确认 F1 已恢复并结案', from: okA.from, to: okA.to, evidenceIds: [eAOk] }, { expectedVersion: recA.json().version });
      expect(closeA.statusCode).toBe(200);
      expect(await c.state()).toMatchObject({ lifecycle: 'closed', problemStatus: 'resolved' });
      expect(await readState('drill_table_a')).toBe('settled');
      const history = (await c.getFb()).json();
      expect(history.items[0].references.map((r: any) => r.id)).toEqual([eAOk]);
      expect(history.items[1].verification.faultVerifications).toEqual(fv);
    } finally { await unlockRow(lockA); }
  });

  it('R9-2: two independent legacy faults F1/F2 reject partial B-only closure and succeed once F1 is also unlocked and attested', async () => {
    const c = await setupCase();
    let lockA: PoolConnection | null = null, lockB: PoolConnection | null = null;
    try {
      lockA = await lockRow('drill_table_a'); lockB = await lockRow('drill_table_b');
      const failA = await trySettleNowait('drill_table_a'), failB = await trySettleNowait('drill_table_b');
      expect([failA.code, failB.code]).toEqual(['ER_LOCK_NOWAIT', 'ER_LOCK_NOWAIT']);
      const eAFail = await c.capture('order_settlement', failA.rawText!), eBFail = await c.capture('order_settlement', failB.rawText!);
      await c.bindFacts([{ statement: 'F1: 表 A:1 失败（旧驱动文本）', evidenceIds: [eAFail] }, { statement: 'F2: 表 B:1 失败（旧驱动文本）', evidenceIds: [eBFail] }]);

      await unlockRow(lockB); lockB = null;
      const okB = await trySettleNowait('drill_table_b');
      expect(okB).toMatchObject({ ok: true, observedState: 'settled' });
      const eBOk = await c.capture('order_settlement', settlePayload('drill_table_b', okB));
      const recB = await c.postRecovery({ method: '解锁 B:1 并复做原操作读回 settled', from: okB.from, to: okB.to, evidenceIds: [eBOk], faultVerifications: [{ faultEvidenceIds: [eBFail], proofEvidenceIds: [eBOk], basis: 'E-B-ok 仅覆盖 F2 (B:1)' }] }, { note: '仅核验 B:1 恢复，A:1 仍待处理' });
      expect(recB.statusCode).toBe(200);
      const verAfterRecB = recB.json().version;

      const partialClose = await c.postClose({ method: '仅用 B:1 关闭整案', from: okB.from, to: okB.to, evidenceIds: [eBOk] }, { expectedVersion: verAfterRecB });
      expect(partialClose.statusCode).toBe(400);
      expect(partialClose.json().error).toBe('INVESTIGATION_INPUT_INVALID');
      expect(partialClose.json().detail).toContain(eAFail);
      expect(await c.state()).toMatchObject({ version: verAfterRecB, lifecycle: 'open', problemStatus: 'unconfirmed' });
      expect(await trySettleNowait('drill_table_a')).toMatchObject({ ok: false, code: 'ER_LOCK_NOWAIT', observedState: 'pending' });
      expect((await c.getFb()).json().items).toHaveLength(1);

      const reuseCheat = await c.postClose({ method: '试图复用 E-B-ok 覆盖 F1', from: okB.from, to: okB.to, evidenceIds: [eBOk], faultVerifications: [{ faultEvidenceIds: [eAFail], proofEvidenceIds: [eBOk] }] }, { expectedVersion: verAfterRecB });
      expect(reuseCheat.statusCode).toBe(400);
      expect(await c.state()).toMatchObject({ version: verAfterRecB, lifecycle: 'open', problemStatus: 'unconfirmed' });

      await unlockRow(lockA); lockA = null;
      const okA = await trySettleNowait('drill_table_a');
      expect(okA).toMatchObject({ ok: true, observedState: 'settled' });
      const eAOk = await c.capture('order_settlement', settlePayload('drill_table_a', okA));
      const recA = await c.postRecovery({ method: '解锁 A:1 并复做原操作读回 settled', from: okA.from, to: okA.to, evidenceIds: [eAOk], faultVerifications: [{ faultEvidenceIds: [eAFail], proofEvidenceIds: [eAOk], basis: 'E-A-ok 覆盖 F1 (A:1)' }] }, { expectedVersion: verAfterRecB, note: '补齐 F1 (A:1) 解锁复测' });
      expect(recA.statusCode).toBe(200);

      const fullClose = await c.postClose({ method: 'F1 与 F2 均已完成授权复测', from: okA.from, to: okA.to, evidenceIds: [eAOk, eBOk] }, { expectedVersion: recA.json().version });
      expect(fullClose.statusCode).toBe(200);
      expect(await c.state()).toMatchObject({ lifecycle: 'closed', problemStatus: 'resolved' });
      expect([await readState('drill_table_a'), await readState('drill_table_b')]).toEqual(['settled', 'settled']);
      expect((await c.getFb()).json().items[0].references.map((r: any) => r.id).sort()).toEqual([eAOk, eBOk].sort());
    } finally { await unlockRow(lockA); await unlockRow(lockB); }
  });

  it('R9-3: single fault citing both legacy text and structured failure closes cleanly with explicit same-fault correlation', async () => {
    const c = await setupCase();
    let lockA: PoolConnection | null = null;
    try {
      lockA = await lockRow('drill_table_a');
      const fail1 = await trySettleNowait('drill_table_a'), fail2 = await trySettleNowait('drill_table_a');
      expect([fail1.code, fail2.code]).toEqual(['ER_LOCK_NOWAIT', 'ER_LOCK_NOWAIT']);
      const eAFailText = await c.capture('order_settlement', fail1.rawText!);
      const eAFailStructured = await c.capture('order_settlement', settlePayload('drill_table_a', { ...fail2, observedState: 'pending' }, 'ER_LOCK_NOWAIT'));
      await c.bindFacts([{ statement: 'F1: 表 A:1 因同一把行锁两次结算失败（含旧文本与结构化双回执）', evidenceIds: [eAFailText, eAFailStructured] }]);

      await unlockRow(lockA); lockA = null;
      const okA = await trySettleNowait('drill_table_a');
      expect(okA).toMatchObject({ ok: true, observedState: 'settled' });
      const eAOk = await c.capture('order_settlement', settlePayload('drill_table_a', okA));

      expect((await c.postRecovery({ method: '缺少同故障关联依据', from: okA.from, to: okA.to, evidenceIds: [eAOk], faultVerifications: [{ faultEvidenceIds: [eAFailText, eAFailStructured], proofEvidenceIds: [eAOk] }] })).statusCode).toBe(400);
      expect((await c.postClose({ method: '未声明双失败回执同属 F1', from: okA.from, to: okA.to, evidenceIds: [eAOk], faultVerifications: [{ faultEvidenceIds: [eAFailText], proofEvidenceIds: [eAOk] }] })).statusCode).toBe(400);
      expect(await c.state()).toMatchObject({ lifecycle: 'open', problemStatus: 'unconfirmed' });

      const okB = await trySettleNowait('drill_table_b');
      const eBOk = await c.capture('order_settlement', settlePayload('drill_table_b', okB));
      expect((await c.postRecovery({ method: '用错误表 B:1 关联 A:1 双回执', from: okB.from, to: okB.to, evidenceIds: [eBOk], faultVerifications: [{ faultEvidenceIds: [eAFailText, eAFailStructured], proofEvidenceIds: [eBOk], basis: '错误关联' }] })).statusCode).toBe(400);

      const basis = '两次失败均发生在同一事务锁住 A:1 时执行 settle table_a 1，解锁后由 E-A-ok 复测并独立读回 settled';
      const rec = await c.postRecovery({ method: '解锁 A:1 后复做原操作并读回 settled', from: okA.from, to: okA.to, evidenceIds: [eAOk], faultVerifications: [{ faultEvidenceIds: [eAFailText, eAFailStructured], proofEvidenceIds: [eAOk], basis }] }, { note: '确认两份历史失败回执同属 F1 且已由 E-A-ok 验证恢复' });
      expect(rec.statusCode).toBe(200);
      const close = await c.postClose({ method: 'F1 恢复确认结案', from: okA.from, to: okA.to, evidenceIds: [eAOk] }, { expectedVersion: rec.json().version });
      expect(close.statusCode).toBe(200);
      expect(await c.state()).toMatchObject({ lifecycle: 'closed', problemStatus: 'resolved' });
      expect(await readState('drill_table_a')).toBe('settled');
      const history = (await c.getFb()).json();
      expect(history.items[0].references.map((r: any) => r.id)).toEqual([eAOk]);
      expect(history.items[1].verification.faultVerifications).toEqual([{ faultEvidenceIds: [eAFailText, eAFailStructured], proofEvidenceIds: [eAOk], basis }]);
      expect((await f.results.list(f.owner, c.s.inv.id)).items[0].result.facts[0].evidenceIds).toEqual([eAFailText, eAFailStructured]);
    } finally { await unlockRow(lockA); }
  });

  it('preserves unconfirmed closure exit, >200 evidence history, cross-instance, case/leading-space PK, reopen/counter invalidation, permissions, version conflicts, and idempotency', async () => {
    const from = new Date(Date.now() - 30_000).toISOString(), to = new Date(Date.now() - 1000).toISOString();

    // 1. Authorized unconfirmed close preserves raw evidence; viewer denied
    {
      const c = await setupCase();
      const eFail = await c.capture('order_settlement', LEGACY_LOCK_TEXT);
      await c.bindFacts([{ statement: '旧驱动文本失败', evidenceIds: [eFail] }]);
      expect((await c.post({ ...c.s.base, kind: 'close', lifecycle: 'closed', problemStatus: 'unconfirmed' }, f.tokens.viewer)).statusCode).toBe(403);
      expect((await c.post({ ...c.s.base, kind: 'close', lifecycle: 'closed', problemStatus: 'unconfirmed', note: '旧回执缺少目标且未复测，按未验证恢复结案' })).statusCode).toBe(200);
      expect(await c.state()).toMatchObject({ lifecycle: 'closed', problemStatus: 'unconfirmed' });
      expect((await f.results.list(f.owner, c.s.inv.id)).items[0].result.facts[0].evidenceIds).toEqual([eFail]);
    }

    // 2. Passive metric blocked; idempotency & version conflict work with faultVerifications
    {
      const c = await setupCase();
      const eFail = await c.capture('order_settlement', LEGACY_LOCK_TEXT);
      await c.bindFacts([{ statement: '旧驱动文本失败', evidenceIds: [eFail] }]);
      const ePassive = await c.capture('query_metrics', { observedFrom: from, observedTo: to, metric: 'mysql.locks', value: 0 });
      expect((await c.postRecovery({ method: '被动指标', from, to, evidenceIds: [ePassive], faultVerifications: [{ faultEvidenceIds: [eFail], proofEvidenceIds: [ePassive] }] })).statusCode).toBe(400);

      const eOk = await c.capture('order_settlement', { instanceId: 101, operation: 'settle table_a 1', target: { table: 'drill_table_a', id: 1 }, outcome: 'committed', observedState: 'settled', observedFrom: from, observedTo: to });
      const idemKey = randomUUID();
      const payload = { ...c.s.base, kind: 'recovery', verification: { method: '幂等核验', from, to, evidenceIds: [eOk], faultVerifications: [{ faultEvidenceIds: [eFail], proofEvidenceIds: [eOk], basis: '核验 A:1' }] } };
      const first = await c.post(payload, f.tokens.operator, idemKey), replay = await c.post(payload, f.tokens.operator, idemKey);
      expect([first.statusCode, replay.statusCode]).toEqual([200, 200]);
      expect(replay.json().id).toBe(first.json().id);
      const mismatch = await c.post({ ...payload, note: 'changed' }, f.tokens.operator, idemKey);
      expect(mismatch.statusCode).toBe(409); expect(mismatch.json().error).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
      const staleVersion = await c.post({ ...payload, expectedVersion: c.s.base.expectedVersion }, f.tokens.operator, randomUUID());
      expect(staleVersion.statusCode).toBe(409); expect(staleVersion.json().error).toBe('VERSION_CONFLICT');
    }

    // 3. Reopen & counter-rating invalidate prior recovery links
    {
      const c = await setupCase();
      const eFail = await c.capture('order_settlement', LEGACY_LOCK_TEXT);
      await c.bindFacts([{ statement: '旧驱动文本失败', evidenceIds: [eFail] }]);
      const okRec = (f0: string, t0: string) => c.capture('order_settlement', { instanceId: 101, operation: 'settle table_a 1', target: { table: 'drill_table_a', id: 1 }, outcome: 'committed', observedState: 'settled', observedFrom: f0, observedTo: t0 });
      const eOk1 = await okRec(from, to);
      const rec1 = await c.postRecovery({ method: '首轮核验', from, to, evidenceIds: [eOk1], faultVerifications: [{ faultEvidenceIds: [eFail], proofEvidenceIds: [eOk1] }] });
      expect(rec1.statusCode).toBe(200);
      const close1 = await c.postClose({ method: '首轮关单', from, to, evidenceIds: [eOk1] }, { expectedVersion: rec1.json().version });
      expect(close1.statusCode).toBe(200);
      const reopened = await new MysqlInvestigationStore(() => f.pool, f.authorization.forActor(f.owner)).patch({ kind: 'user', id: 101 }, c.s.inv.id, { expectedVersion: close1.json().version, lifecycle: 'open' });
      const stale = await c.postClose({ method: '重开后复用旧验证', from, to, evidenceIds: [eOk1] }, { expectedVersion: reopened.version });
      expect(stale.statusCode).toBe(409); expect(stale.json().error).toBe('VERSION_CONFLICT');

      await new Promise(r => setTimeout(r, 25));
      const postFrom = new Date(Date.now() - 10).toISOString(), postTo = new Date(Date.now() - 1).toISOString();
      const eOk2 = await okRec(postFrom, postTo);
      expect((await c.postClose({ method: '重开后未重新关联', from: postFrom, to: postTo, evidenceIds: [eOk2] }, { expectedVersion: reopened.version })).statusCode).toBe(400);
      const rec2 = await c.postRecovery({ method: '重开后核验', from: postFrom, to: postTo, evidenceIds: [eOk2], faultVerifications: [{ faultEvidenceIds: [eFail], proofEvidenceIds: [eOk2] }] }, { expectedVersion: reopened.version });
      expect(rec2.statusCode).toBe(200);
      const counter = await c.post({ ...c.s.base, expectedVersion: rec2.json().version, kind: 'rating', rating: 'incorrect', note: '问题复发' });
      expect(counter.statusCode).toBe(200);
      await new Promise(r => setTimeout(r, 20));
      const passive = await c.capture('query_metrics', { observedFrom: postFrom, observedTo: postTo, metric: 'cpu', value: 10 });
      expect([400, 409]).toContain((await c.postClose({ method: '旧核验加被动指标绕过反证', from: postFrom, to: postTo, evidenceIds: [eOk2, passive] }, { expectedVersion: counter.json().version })).statusCode);
    }

    // 4. Structured controls: >200 evidence history with late failure, cross-instance, case-sensitive & leading-space PK
    {
      const c = await setupCase();
      const [sampleEv] = await f.rows('SELECT expires_at FROM investigation_evidence WHERE investigation_id=? LIMIT 1', [c.s.inv.id]);
      const resScope = [{ type: 'instance', id: 101 }, { type: 'instance', id: 102 }];
      const dummy = Array.from({ length: 210 }, (_, i) => [`00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`, c.s.inv.id, c.s.binding.requestId, c.s.binding.runId, Buffer.from(`dummy:${i}`), `h${i}`, `c${i}`, JSON.stringify({ source: `tool:dummy-${i}`, toolName: 'query_metrics', summary: 'ok', resources: resScope }), JSON.stringify({ metric: 'cpu', value: i }), sampleEv.expires_at]);
      await f.rows('INSERT INTO investigation_evidence (id, investigation_id, request_id, run_id, source_key, payload_hash, content_hash, metadata_json, raw_json, expires_at) VALUES ?', [dummy]);
      const lateFailId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
      await f.rows('INSERT INTO investigation_evidence (id, investigation_id, request_id, run_id, source_key, payload_hash, content_hash, metadata_json, raw_json, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [lateFailId, c.s.inv.id, c.s.binding.requestId, c.s.binding.runId, Buffer.from('canonical-tool:late-pk'), 'h-late', 'c-late', JSON.stringify({ source: 'tool:late-pk', toolName: 'order_settlement', summary: 'failed', resources: resScope }), JSON.stringify({ instanceId: 101, operation: 'settle order', target: 'key_review.orders:B17', outcome: 'ER_LOCK_NOWAIT', observedFrom: from, observedTo: to }), sampleEv.expires_at]);
      await c.bindFacts([{ statement: '长历史靠后的主键失败', evidenceIds: [lateFailId] }]);

      for (const [inst, tgt] of [[102, 'key_review.orders:B17'], [101, 'key_review.orders:b17'], [101, 'key_review.orders: B17']] as const) {
        const badProof = await c.capture('order_settlement', { instanceId: inst, operation: 'settle order', target: tgt, outcome: 'committed', observedFrom: from, observedTo: to });
        expect((await c.postClose({ method: 'wrong structured target', from, to, evidenceIds: [badProof] })).statusCode).toBe(400);
      }
      const exactMatch = await c.capture('order_settlement', { instanceId: 101, operation: 'settle order', target: { schema: 'key_review', table: 'orders', id: 'B17' }, outcome: 'committed', observedFrom: from, observedTo: to });
      expect((await c.postClose({ method: 'exact structured match', from, to, evidenceIds: [exactMatch] })).statusCode).toBe(200);
    }

    // 5. R13-3: successful receipt S-C retains failureReceipt=false after retention expiry & raw purge
    {
      const c = await setupCase();
      const sCId = await c.capture('order_settlement', { instanceId: 102, operation: 'settle order c', target: { schema: target.database, table: 'drill_table_b', id: 1 }, outcome: 'committed', observedState: 'settled', observedFrom: from, observedTo: to });
      await c.bindFacts([{ statement: '表 B 行 1 正常已提交', evidenceIds: [sCId] }]);
      expect(await f.evidence.get(f.owner, c.s.inv.id, sCId, false)).toMatchObject({ status: 'available', failureReceipt: false });
      await f.rows('UPDATE investigation_evidence SET expires_at=DATE_SUB(NOW(3), INTERVAL 1 DAY) WHERE id=?', [sCId]);
      expect(await f.evidence.get(f.owner, c.s.inv.id, sCId, false)).toMatchObject({ status: 'expired', expiryReason: 'RETENTION_EXPIRED', failureReceipt: false });
      const rawView = await f.evidence.get(f.owner, c.s.inv.id, sCId, true);
      expect(rawView).toMatchObject({ status: 'expired', failureReceipt: false }); expect(rawView.raw).toBeUndefined();
      const [dbEv] = await f.rows('SELECT raw_json, expired_at FROM investigation_evidence WHERE id=?', [sCId]);
      expect(dbEv.raw_json).toBeNull(); expect(dbEv.expired_at).not.toBeNull();
      const pA = await c.capture('order_settlement', { instanceId: 101, operation: 'settle order a', target: { schema: target.database, table: 'drill_table_a', id: 1 }, outcome: 'committed', observedState: 'settled', observedFrom: from, observedTo: to });
      expect((await c.postRecovery({ method: '尝试把已过期的成功回执 S-C 当作原失败', from, to, evidenceIds: [pA], faultVerifications: [{ faultEvidenceIds: [sCId], proofEvidenceIds: [pA], basis: '错误把成功回执当失败' }] })).statusCode).toBe(400);
    }
  });

  it.each(['none', 'metadata', 'target', 'collection', 'raw before purge'] as const)(
    '#1122: an expired legacy endpoint needs exact provenance from %s before restored closure', async provenance => {
      const c = await setupCase();
      const from = new Date(Date.now() - 10_000).toISOString(), to = new Date(Date.now() - 1000).toISOString();
      const trimmedEndpoint = 'https://service.invalid/status/export', exactEndpoint = `${trimmedEndpoint}/`;
      const receipt = { instanceId: 101, operation: 'export archive', observedFrom: from, observedTo: to };
      const failed = await c.capture('archive_export', { ...receipt, endpoint: exactEndpoint, outcome: 'failed' });
      await c.bindFacts([{ statement: '原导出检查失败', evidenceIds: [failed] }]);
      await f.rows(`UPDATE investigation_evidence SET metadata_json=JSON_REMOVE(JSON_SET(metadata_json, '$.faultIdentity.endpoint', ?), '$.faultIdentity.endpointExact'), expires_at=DATE_SUB(NOW(3), INTERVAL 1 DAY) WHERE id=?`, [trimmedEndpoint, failed]);
      if (provenance === 'metadata' || provenance === 'target') {
        await f.rows('UPDATE investigation_evidence SET metadata_json=JSON_SET(metadata_json, ?, ?) WHERE id=?', [provenance === 'metadata' ? '$.endpoint' : '$.faultIdentity.targetKey', exactEndpoint, failed]);
      }
      if (provenance === 'collection') {
        const sibling = await c.capture('archive_export', { ...receipt, endpoint: exactEndpoint, outcome: 'failed' });
        await f.rows("UPDATE investigation_evidence SET metadata_json=JSON_SET(metadata_json, '$.collectionId', ?) WHERE id IN (?,?)", [randomUUID(), failed, sibling]);
      }
      if (provenance === 'raw before purge') await f.evidence.get(f.owner, c.s.inv.id, failed, true);
      else await f.rows('UPDATE investigation_evidence SET raw_json=NULL, expired_at=NOW(3) WHERE id=?', [failed]);

      const differentPath = await c.capture('archive_export', { ...receipt, endpoint: trimmedEndpoint, outcome: 'succeeded' });
      const mismatched = await c.postClose({ method: '复做原导出检查', from, to, evidenceIds: [differentPath] });
      expect(mismatched.statusCode, mismatched.body).toBe(400);
      expect(mismatched.json().detail).toContain(failed);
      expect(await c.state()).toMatchObject({ lifecycle: 'open', problemStatus: 'unconfirmed' });

      const matchingPath = await c.capture('archive_export', { ...receipt, ...(provenance === 'target' ? { target: exactEndpoint } : {}), endpoint: exactEndpoint, outcome: 'succeeded' });
      const matched = await c.postClose({ method: '复做原导出检查', from, to, evidenceIds: [matchingPath] });
      expect(matched.statusCode, matched.body).toBe(provenance === 'none' ? 400 : 200);
      if (provenance === 'none') {
        const manual = await c.post({ ...c.s.base, kind: 'close', lifecycle: 'closed', problemStatus: 'unconfirmed' });
        expect(manual.statusCode, manual.body).toBe(200);
        expect(await c.state()).toMatchObject({ lifecycle: 'closed', problemStatus: 'unconfirmed' });
      } else expect(await c.state()).toMatchObject({ lifecycle: 'closed', problemStatus: 'resolved' });
    },
  );

  it('R14-1: expired original fault retains failureReceipt and faultIdentity across read-triggered and background purge', async () => {
    const runExpiredFaultFlow = async (purgeMode: 'get_raw_read' | 'purge_expired') => {
      const from = new Date(Date.now() - 120_000).toISOString();
      const created = await f.bridge.create(f.owner, {
        idempotencyKey: randomUUID(), title: `R14-1 过期原失败保留核验 (${purgeMode})`, goal: '验证原失败到期清理原文后仍保留待核验故障身份',
        profileId: 'ops', profileVersion: 1, resources: [{ type: 'instance', id: 101, role: 'primary' }],
        context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } },
      }, { message: '执行 A/B 行事务操作并锁定', idempotencyKey: randomUUID() });
      const inv = created.investigation, reqId = created.acceptance!.requestId;
      await f.rows("INSERT IGNORE INTO investigation_members (investigation_id,user_id,role,granted_by) VALUES (?,103,'operator',101)", [inv.id]);
      const [reqRow] = await f.rows('SELECT message_id FROM investigation_requests WHERE id=?', [reqId]);
      const { run } = await new AgentRunService(() => f.pool as never).claim(f.owner.userId, inv.sessionId, reqRow.message_id, `investigation:${reqId}`);
      const binding = { investigationId: inv.id, requestId: reqId, runId: run.id };
      const cap = async (toolName: string, raw: Record<string, unknown>) => {
        const callId = randomUUID();
        return (await f.evidence.put(f.owner, binding, `canonical-tool:${callId}`, {
          source: `tool:${callId}`, toolName, summary: '事务操作回执', resources: [{ type: 'instance', id: 101 }],
          observedFrom: String(raw.observedFrom ?? from), observedTo: String(raw.observedTo ?? new Date(Date.now() - 10).toISOString()),
          collectedAt: new Date(Date.now() - 5).toISOString(), raw,
        })).id;
      };
      const post = (body: Record<string, unknown>) => f.app.inject({ method: 'POST', url: `/api/investigations/${inv.id}/feedback`, headers: { authorization: `Bearer ${f.tokens.operator}`, 'idempotency-key': randomUUID() }, payload: body });

      const lockA = await lockRow('drill_table_a'), lockB = await lockRow('drill_table_b');
      try {
        const tryA = await trySettleNowait('drill_table_a'), tryB = await trySettleNowait('drill_table_b');
        expect([tryA.ok, tryB.ok, tryA.observedState, tryB.observedState]).toEqual([false, false, 'pending', 'pending']);
        const failAId = await cap('order_settlement', settlePayload('drill_table_a', tryA, tryA.code, 'settle order row'));
        const failBId = await cap('order_settlement', settlePayload('drill_table_b', tryB, tryB.code, 'settle order row'));
        const savedRes = await f.results.put(f.owner, binding, randomUUID(), 0, {
          schemaVersion: 2, subject: { kind: 'resource', resource: { type: 'instance', id: 101 } }, summary: 'V2 并列引用 A 与 B 两项独立故障',
          facts: [{ statement: '表 A 主键 1 锁定失败', evidenceIds: [failAId] }, { statement: '表 B 主键 1 锁定失败', evidenceIds: [failBId] }],
          hypotheses: [], claims: [], rootCauseVerification: { status: 'unverified' }, unresolvedQuestions: [], recommendations: [], problemStatus: 'unconfirmed',
          provenance: { modelVersion: 'synthetic', promptVersion: 'synthetic', toolVersions: {}, runtimeRunId: run.id, usageStatus: 'unavailable' }, createdAt: new Date().toISOString(),
        });
        await f.rows("UPDATE agent_runs SET state='completed',finished_at=NOW() WHERE id=?", [run.id]);
        await f.rows('UPDATE investigations SET active_request_id=NULL WHERE id=?', [inv.id]);

        await unlockRow(lockA);
        const okA = await trySettleNowait('drill_table_a');
        expect(okA.ok).toBe(true); expect(await readState('drill_table_a')).toBe('settled');
        const proofAId = await cap('order_settlement', settlePayload('drill_table_a', okA, 'committed', 'settle order row'));
        const basePayload = {
          resultId: savedRes.id, resultVersion: savedRes.version, expectedVersion: inv.version, kind: 'close', lifecycle: 'closed', problemStatus: 'resolved',
          note: '仅附 A 的成功复测尝试关闭 V2', verification: { method: '核验表 A 解锁并提交 settled', from: okA.from, to: okA.to, evidenceIds: [proofAId] },
        };
        const beforeExp = await post(basePayload);
        expect(beforeExp.statusCode).toBe(400); expect(beforeExp.json().detail).toContain(failBId);

        await f.rows('UPDATE investigation_evidence SET expires_at=DATE_SUB(NOW(3), INTERVAL 1 DAY) WHERE id=?', [failBId]);
        if (purgeMode === 'get_raw_read') {
          expect(await f.evidence.get(f.owner, inv.id, failBId, true)).toMatchObject({ status: 'expired', expiryReason: 'RETENTION_EXPIRED', failureReceipt: true });
        } else {
          expect(await f.evidence.purgeExpired(200)).toBeGreaterThanOrEqual(1);
          expect(await f.evidence.get(f.owner, inv.id, failBId, false)).toMatchObject({ status: 'expired', failureReceipt: true });
        }
        const [evBRow] = await f.rows('SELECT raw_json, expired_at, JSON_EXTRACT(metadata_json, "$.failureReceipt") AS failure_flag FROM investigation_evidence WHERE id=?', [failBId]);
        expect(evBRow.raw_json).toBeNull(); expect(evBRow.expired_at).not.toBeNull(); expect(Boolean(evBRow.failure_flag)).toBe(true);
        expect((await f.evidence.get(f.owner, inv.id, failAId, false)).status).toBe('available');
        expect((await f.evidence.get(f.owner, inv.id, proofAId, false)).status).toBe('available');

        const afterExp = await post(basePayload);
        expect(afterExp.statusCode).toBe(400); expect(afterExp.json().detail).toContain(failBId);
        expect((await f.rows('SELECT version, lifecycle, problem_status FROM investigations WHERE id=?', [inv.id]))[0]).toMatchObject({ version: inv.version, lifecycle: 'open', problem_status: 'unconfirmed' });
        expect((await f.feedback.list(f.owner, inv.id)).items).toHaveLength(0);
        expect(await trySettleNowait('drill_table_b')).toMatchObject({ ok: false, observedState: 'pending' });
        expect((await post({ ...basePayload, verification: { ...basePayload.verification, faultVerifications: [{ faultEvidenceIds: [failAId, failBId], proofEvidenceIds: [proofAId], basis: '试图用 P-A 强行覆盖过期 E-B' }] } })).statusCode).toBe(400);

        await unlockRow(lockB);
        const okB = await trySettleNowait('drill_table_b');
        expect(okB.ok).toBe(true); expect(await readState('drill_table_b')).toBe('settled');
        const proofBId = await cap('order_settlement', settlePayload('drill_table_b', okB, 'committed', 'settle order row'));
        const closeBoth = await post({ ...basePayload, note: 'A、B 均已真实恢复后关单', verification: { method: '分别取得表 A 与表 B 的 settled 复测', from: okB.from, to: okB.to, evidenceIds: [proofAId, proofBId] } });
        expect(closeBoth.statusCode, closeBoth.body).toBe(200);
        expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [inv.id]))[0]).toMatchObject({ lifecycle: 'closed', problem_status: 'resolved' });
      } finally { await unlockRow(lockA).catch(() => {}); await unlockRow(lockB).catch(() => {}); }
    };
    await runExpiredFaultFlow('get_raw_read');
    await resetDrillTables();
    await runExpiredFaultFlow('purge_expired');
  }, 30_000);
});
