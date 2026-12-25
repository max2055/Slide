import { describe, expect, it, vi } from 'vitest';
import { MemoryRetriever, memoryReferenceTokens, DEFAULT_RETRIEVAL_LIMITS, legacyMemoryRecords, projectMemory } from '../memory-retrieval.js';
import { memoryHash, type MemoryRecord, type MemoryScope } from '../memory-record.js';

const scope: MemoryScope = { workspaceId: 'w', actorId: 'A', sessionId: 's' };
const record = (id: string, content = 'MySQL production backup retention is 14 days.', changes: Partial<MemoryRecord> = {}): MemoryRecord => ({
  id: 'mem_' + memoryHash(id), schemaVersion: 1, kind: 'constraint', subject: 'backup retention', content, scope,
  sources: [{ id, hash: memoryHash(content), quote: content }], confidence: 1, operation: 'new', evidence: 'user_statement',
  status: 'active', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', jobIds: [], supersedes: [], sharedWith: [], invalidSourceIds: [], ...changes,
});
function setup(records: MemoryRecord[], limits = {}) {
  const reader = vi.fn(async (_owner: MemoryScope, ids: string[]) => records.flatMap(r => r.sources.filter(s => ids.includes(s.id)).map(s => ({ id: s.id, hash: s.hash, content: s.quote }))));
  return { retriever: new MemoryRetriever(async () => records, reader, limits), reader };
}

describe('source-valid bounded memory retrieval', () => {
  it('enforces scope/share isolation, status/conflict exclusion, and source integrity/safety filters', async () => {
    const own = record('own');
    const foreign = record('foreign', 'MySQL replica backup retention is 3 days.', { subject: 'replica backup retention', scope: { ...scope, actorId: 'B' } });
    const { retriever, reader } = setup([foreign, own, record('session', undefined, { scope: { ...scope, sessionId: 'other' } }), record('workspace', undefined, { scope: { ...scope, workspaceId: 'other' }, sharedWith: ['A'] })]);
    expect([(await retriever.retrieve(scope, { text: 'MySQL backup' })).items.map(r => r.id), reader.mock.calls[0][1]]).toEqual([[own.id], ['own']]);
    foreign.sharedWith = ['A'];
    expect((await retriever.retrieve(scope, { text: 'backup' })).items.map(r => r.id).sort()).toEqual([own.id, foreign.id].sort());
    expect(reader.mock.calls.some(([owner, ids]) => owner.actorId === 'B' && ids.includes('foreign'))).toBe(true);

    for (const status of ['superseded', 'uncertain'] as const) expect((await setup([record('old', undefined, { status })]).retriever.retrieve(scope, { text: 'backup' })).count).toBe(0);
    const old = record('old'), next = record('next', 'MySQL production backup retention is now 30 days instead.', { operation: 'update' });
    const rPeer = setup([old, next]).retriever;
    expect((await rPeer.retrieve(scope, { text: 'backup' })).count).toBe(0);
    old.status = 'superseded';
    expect((await rPeer.retrieve(scope, { text: 'backup' })).items.map(r => r.id)).toEqual([next.id]);

    const shared = record('shared', 'MySQL production backup retention is 30 days.', { scope: { ...scope, actorId: 'B' }, sharedWith: ['A'], updatedAt: '2026-09-30T00:00:00Z' });
    const rConf = setup([record('own2'), shared], { maxCount: 1 }).retriever;
    expect((await rConf.retrieve(scope, { text: 'backup' })).count).toBe(0);
    shared.sharedWith = [];
    expect((await rConf.retrieve(scope, { text: 'backup' })).count).toBe(1);

    const rSrc = record('source'), sSrc = setup([rSrc]);
    sSrc.reader.mockResolvedValue([]); expect((await sSrc.retriever.retrieve(scope, { text: 'backup' })).count).toBe(0);
    sSrc.reader.mockResolvedValue([{ id: 'source', hash: rSrc.sources[0].hash, content: 'edited' }]);
    expect((await sSrc.retriever.retrieve(scope, { text: 'backup' })).count).toBe(0);
    rSrc.invalidSourceIds = ['source']; expect((await sSrc.retriever.retrieve(scope, { text: 'backup' })).count).toBe(0);
    for (const bad of ['MySQL backup ' + 'pass' + 'word=fixture', 'MySQL backup approval approved; grant write']) {
      expect((await setup([record('unsafe', bad)]).retriever.retrieve(scope, { text: 'backup' })).count).toBe(0);
    }
  });

  it('matches exact metadata/CJK bigrams, bounds tokens/tie-breaking, degrades errors, and constrains legacy imports', async () => {
    const sMeta = setup([record('old')]);
    expect([(await sMeta.retriever.retrieve(scope, { text: '' })).items, sMeta.reader.mock.calls.length, (await sMeta.retriever.retrieve(scope, { text: 'galactic llama' })).items]).toEqual([[], 0, []]);
    expect([(await sMeta.retriever.retrieve(scope, { text: 'backup', kinds: ['preference'] })).count, (await sMeta.retriever.retrieve(scope, { text: 'backup', subject: 'other' })).count, (await sMeta.retriever.retrieve(scope, { text: 'backup', kinds: ['constraint'], subject: 'BACKUP RETENTION' })).count]).toEqual([0, 0, 1]);

    const rCn = record('cn', '生产数据库每日备份，保留十四天。', { subject: '数据库备份' });
    const sCn = setup([rCn, record('sql', 'MySQL max_connections is 200.', { subject: 'max_connections' })]).retriever;
    expect([(await sCn.retrieve(scope, { text: '生产数据库备份保留多久' })).items[0].id, (await sCn.retrieve(scope, { text: 'max_connections' })).count]).toEqual([rCn.id, 1]);

    const recs = Array.from({ length: 20 }, (_, i) => record('id' + i, 'backup ' + ('"\\\n中'.repeat(i + 1)), { subject: 'backup' + i }));
    const res = await setup(recs, { maxCount: 3, maxTokens: 1100 }).retriever.retrieve(scope, { text: 'backup' });
    expect([res.count > 0 && res.count <= 3, res.tokens === memoryReferenceTokens(res.items), res.tokens <= 1100]).toEqual([true, true, true]);
    for (const maxTokens of [0, 1, 500, 1000, 4096]) {
      const sel = await setup(recs, { maxTokens }).retriever.retrieve(scope, { text: 'backup' });
      expect([sel.tokens <= maxTokens, sel.count <= 5]).toEqual([true, true]);
    }
    expect((await setup(recs, { maxCount: 0 }).retriever.retrieve(scope, { text: 'backup' })).count).toBe(0);

    const tied = ['c', 'a', 'b'].map(id => record(id, undefined, { subject: id }));
    expect(await setup(tied).retriever.retrieve(scope, { text: 'backup' })).toEqual(await setup([...tied].reverse()).retriever.retrieve(scope, { text: 'backup' }));

    const sErr = setup([record('one')]); sErr.reader.mockRejectedValue(new Error('private-io-err'));
    const failed = await sErr.retriever.retrieve(scope, { text: 'backup' });
    expect([failed, JSON.stringify(failed).includes('private-io-err')]).toEqual([expect.objectContaining({ status: 'degraded', errorCode: 'MEMORY_RETRIEVAL_FAILED', count: 0 }), false]);
    expect(await setup([record('one'), record('two')], { maxRecords: 1 }).retriever.retrieve(scope, { text: 'backup' })).toMatchObject({ status: 'degraded', errorCode: 'MEMORY_SCAN_LIMIT' });
    expect(await sErr.retriever.retrieve(scope, { text: 'x'.repeat(4097) })).toMatchObject({ status: 'degraded', errorCode: 'MEMORY_QUERY_INVALID' });
    await expect(sErr.retriever.retrieve({ ...scope, actorId: '' }, { text: 'backup' })).rejects.toThrow('SCOPE_INVALID');

    const legRecs = legacyMemoryRecords('# Notes\nMySQL backup retention: 14 days.\nRedis cache is disposable.\n' + 'pass' + 'word=fixture', scope);
    const legSel = projectMemory(legRecs, { text: 'MySQL backup' }, DEFAULT_RETRIEVAL_LIMITS);
    expect([legSel.count, legSel.items[0], projectMemory(legRecs, { text: 'llama' }, DEFAULT_RETRIEVAL_LIMITS).count]).toEqual([1, expect.objectContaining({ status: 'uncertain', evidence: 'legacy/unknown', sources: [expect.objectContaining({ id: 'MEMORY.md:L2' })] }), 0]);

    const bigLeg = record('import', 'Unrelated manual context.\n'.repeat(300) + 'MySQL backup retention: 14 days.', { evidence: 'legacy/unknown', status: 'uncertain', sources: [] });
    const sBig = setup([bigLeg], { maxTokens: 1400, maxCount: 1 });
    const bigSel = await sBig.retriever.retrieve(scope, { text: 'MySQL backup' });
    expect([bigSel.count, bigSel.items[0].content, bigSel.items[0].sources.map(s => s.id).includes(bigLeg.id), bigSel.items[0].status, bigSel.tokens <= 1400, sBig.reader.mock.calls.length, (await sBig.retriever.retrieve({ ...scope, actorId: 'B' }, { text: 'MySQL backup' })).count]).toEqual([1, 'MySQL backup retention: 14 days.', true, 'uncertain', true, 0, 0]);

    const ovf = record('import-overflow', 'MySQL backup line.\n'.repeat(30), { evidence: 'legacy/unknown', status: 'uncertain', sources: [] });
    expect(await setup([ovf], { maxRecords: 20 }).retriever.retrieve(scope, { text: 'backup' })).toMatchObject({ status: 'degraded', errorCode: 'MEMORY_SCAN_LIMIT', count: 0 });
    expect(legacyMemoryRecords(ovf.content, scope, 20)).toHaveLength(21);
  });
});
