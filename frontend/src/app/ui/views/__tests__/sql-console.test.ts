import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CompletionContext } from '@codemirror/autocomplete';
import { EditorState } from '@codemirror/state';
import { PostgreSQL } from '@codemirror/lang-sql';
import '../sql-console.js';
import type { SqlConsolePage } from '../sql-console.js';
import { fakeJwt } from '../../../../testing/test-harness.ts';

type ConsoleUnderTest = any;

function page(): ConsoleUnderTest {
  const ConsolePage = customElements.get('sql-console-page') as typeof SqlConsolePage;
  return new ConsolePage() as ConsoleUnderTest;
}

function completionContext(text: string): CompletionContext {
  return new CompletionContext(EditorState.create({ doc: text }), text.length, true);
}

function makeEditor(getDoc: () => string, opts: { getSlice?: () => string; empty?: boolean; destroy?: ReturnType<typeof vi.fn> } = {}) {
  const getSlice = opts.getSlice ?? getDoc;
  return {
    ...(opts.destroy ? { destroy: opts.destroy } : {}),
    state: {
      doc: { toString: getDoc },
      selection: { main: { empty: opts.empty ?? false, from: 0, to: opts.empty ? 0 : getSlice().length } },
      sliceDoc: getSlice,
    },
  };
}

function readyPage(opts: {
  id?: number; name?: string; dbType?: string; db?: string; sql?: string;
  editorView?: unknown; userId?: number; tabId?: string;
} = {}): ConsoleUnderTest {
  if (opts.userId !== undefined) localStorage.setItem('user', JSON.stringify({ id: opts.userId }));
  const subject = page();
  const id = opts.id ?? 101;
  const sql = opts.sql ?? 'SELECT 1';
  subject.canQuery = true;
  subject.instanceListLoading = false;
  subject.instances = [{ id, name: opts.name ?? 'mysql-1', db_type: opts.dbType ?? 'mysql', ...(opts.db ? { database_name: opts.db } : {}) }];
  subject.selectedId = id;
  subject.selectedDatabase = opts.db ?? 'review_a';
  const tabId = opts.tabId ?? 'tab-1';
  subject.tabs = [{
    id: tabId, name: 'query', sql, sqlVersion: 0,
    editorView: 'editorView' in opts ? opts.editorView : makeEditor(() => sql),
    result: null, error: null, approvalResult: null,
  }];
  subject.activeTabId = tabId;
  return subject;
}

function makeReceipt(overrides: Record<string, unknown> = {}) {
  return {
    operationId: 'pending:key-1', idempotencyKey: 'key-1', instanceId: 101,
    database: 'review_a', sourceLabel: 'review · review_a',
    sqlText: 'INSERT INTO entries (category) VALUES (1)', tabId: 'closed-tab',
    kind: 'unknown' as const, message: '执行结果尚待核实',
    ...overrides,
  };
}

describe('SQL Console', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('Blob', class {
      content: string;
      constructor(parts: unknown[]) { this.content = parts.join(''); }
      text() { return Promise.resolve(this.content); }
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });

  it('custom element is registered', () => {
    expect(customElements.get('sql-console-page')).toBeDefined();
  });

  describe('SQLC-01: Schema-driven autocomplete', () => {
    it('uses the PostgreSQL dialect for a selected PostgreSQL database', () => {
      const subject = page();
      subject.instances = [{ id: 9, db_type: 'postgresql' }];
      subject.selectedId = 9;
      expect(subject._sqlLanguage().language).toBe(PostgreSQL.language);
    });

    it('uses a quoted schema and alias to disambiguate tables with the same name', () => {
      const subject = page();
      subject.instances = [{ id: 9, db_type: 'postgresql' }];
      subject.selectedId = 9;
      subject.schemas = ['sales', 'ops'].map(schema => ({ schema, tables: [{ name: 'orders', columns: [{ name: `${schema}_only`, type: 'bigint', nullable: false }] }] }));
      const doc = 'SELECT 1 FROM "sales"."orders" AS "q" WHERE "q".';
      const state = EditorState.create({ doc, extensions: [subject._sqlLanguage()] });
      expect(subject._sqlCompletions(new CompletionContext(state, doc.length, true)).options.map((o: any) => o.label)).toEqual(['sales_only']);
    });

    it('clears table expansion when another instance has the same schema and table', async () => {
      const subject = page();
      subject.instances = [{ id: 1, db_type: 'oracle' }, { id: 2, db_type: 'dameng' }];
      subject.selectedId = 1;
      subject.expandedTables = new Set(['same-schema-and-table']);
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json([]));
      await subject._selectInstance(2);
      expect(subject.expandedTables.size).toBe(0);
    });

    it('provides table names and completes only the column prefix after a qualifier', () => {
      const subject = page();
      subject.schemas = [{ schema: 'app', tables: [{ name: 'orders', columns: [{ name: 'id', type: 'bigint', nullable: false }] }] }];
      expect(subject._sqlCompletions(completionContext('select ord')).options.map((o: any) => o.label)).toEqual(['orders']);
      const result = subject._sqlCompletions(completionContext('select orders.i'));
      expect(result.from).toBe('select orders.'.length);
      expect(result.options.map((o: any) => o.label)).toEqual(['id']);
    });

    it('falls back to SQL keywords without schema objects', () => {
      expect(page()._sqlCompletions(completionContext('sel')).options.map((o: any) => o.label)).toContain('SELECT');
    });
  });

  describe('SQLC-02: Sortable result table', () => {
    it('cycles ascending, descending, then unsorted for the same column', () => {
      const subject = page();
      for (const expected of [['id', 'asc'], ['id', 'desc'], [null, null]]) {
        subject._toggleSort('id');
        expect([subject.sortColumn, subject.sortDirection]).toEqual(expected);
      }
    });

    it('keeps null values after non-null values for either sort direction', () => {
      const subject = page();
      subject.sortColumn = 'value';
      subject.sortDirection = 'asc';
      expect(subject._sortRows([{ value: null }, { value: 2 }, { value: 1 }]).map((r: any) => r.value)).toEqual([1, 2, null]);
      subject.sortDirection = 'desc';
      expect(subject._sortRows([{ value: null }, { value: 2 }, { value: 1 }]).map((r: any) => r.value)).toEqual([2, 1, null]);
    });
  });

  describe('SQLC-03: Client-side pagination', () => {
    it.each([
      ['resets to the first page when the page size changes', 25, 3],
      ['supports the all-rows page size state', 'all', 1],
    ] as const)('%s', (_name, size, startPage) => {
      const subject = page();
      subject.currentPage = startPage;
      subject._changePageSize(size);
      expect([subject.pageSize, subject.currentPage]).toEqual([size, 1]);
    });
  });

  describe('SQLC-04: CSV export', () => {
    it.each([
      ['exports columns as the first CSV row', ['id'], [{ id: 1 }], 'id\r\n1'],
      ['escapes delimiters, quotes, and newlines per RFC 4180', ['note'], [{ note: 'a,"b"\nc' }], '"a,""b""\nc"'],
      ['writes null cells as empty strings', ['value'], [{ value: null }], 'value\r\n'],
    ])('%s', async (_name, columns, rows, expected) => {
      const subject = page();
      subject.tabs = [{ id: 'one', name: 'one', sql: '', editorView: null, result: { columns, rows } }];
      subject.activeTabId = 'one';
      let blob: any;
      vi.stubGlobal('URL', { createObjectURL: (v: any) => { blob = v; return 'blob:test'; }, revokeObjectURL: vi.fn() });
      subject._exportCSV();
      expect(await blob!.text()).toContain(expected);
    });
  });

  describe('SQLC-05: Multi-tab editor', () => {
    it('creates tabs with SQL-derived names', () => {
      const subject = page();
      subject.renderRoot = { querySelector: () => null };
      subject._createTab('select * from users');
      expect(subject.tabs).toHaveLength(1);
      expect(subject.tabs[0].name).toBe('select * from users');
    });

    it('persists restorable tab metadata in localStorage', () => {
      const subject = page();
      subject.tabs = [{ id: 'one', name: 'One', sql: 'select 1', editorView: null, result: null }];
      subject.activeTabId = 'one';
      subject.selectedId = 7;
      subject._saveTabs();
      expect(JSON.parse(localStorage.getItem('sql-console-tabs')!)).toMatchObject({ activeId: 'one', instanceId: 7, tabs: [{ sql: 'select 1' }] });
    });

    it('requires confirmation before closing a non-empty editor tab', () => {
      const subject = page();
      subject.tabs = [{ id: 'one', name: 'One', sql: '', editorView: makeEditor(() => 'select 1'), result: null }];
      subject.activeTabId = 'one';
      subject._closeTab('one');
      expect(subject._showTabConfirm).toBe('one');
      expect(subject.tabs).toHaveLength(1);
    });
  });

  describe('SQLC-06: Query history', () => {
    it('requests history with the active search and pagination cursor', async () => {
      const subject = page();
      subject.historySearch = 'orders';
      subject.historyInstanceFilter = 7;
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ items: [{ id: 1 }], total: 1 }) });
      vi.stubGlobal('fetch', fetchMock);
      await subject._loadHistory(true);
      expect(fetchMock.mock.calls[0][0]).toContain('/api/database/instances/7/query-history?');
      expect(fetchMock.mock.calls[0][0]).toContain('search=orders');
      expect(subject.historyItems).toEqual([{ id: 1 }]);
    });

    it('appends the next history batch rather than replacing loaded entries', async () => {
      const subject = page();
      subject.historyInstanceFilter = 7;
      subject.historyItems = [{ id: 1 }];
      subject.historyOffset = 1;
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ items: [{ id: 2 }], total: 2 }) }));
      await subject._loadHistory(false);
      expect(subject.historyItems).toEqual([{ id: 1 }, { id: 2 }]);
    });

    it('loads another history batch only when scrolling near the bottom', () => {
      const subject = page();
      const load = vi.spyOn(subject, '_loadHistory');
      subject._onHistoryScroll({ target: { scrollHeight: 1000, scrollTop: 850, clientHeight: 100 } } as any);
      expect(load).toHaveBeenCalledWith(false);
    });
  });

  describe('SQLC-07: EXPLAIN visualization', () => {
    it('normalizes MySQL JSON plans into a canonical node', () => {
      const result = page()._explainNormalizer({ query_block: { table: { table_name: 'orders', access_type: 'ALL', rows_examined_per_scan: 10 } } }, 'mysql');
      expect(result).toMatchObject({ operation: 'ALL orders', rows: 10 });
    });

    it('renders expandable tree nodes and flattens a plan for table visualization', () => {
      const subject = page();
      const node = { operation: 'root', rows: 1, cost: 1, details: {}, children: [{ operation: 'child', rows: 2, cost: 3, details: {}, children: [] }] };
      expect(subject._renderPlanTree(node).strings.join('')).toContain('plan-node-row');
      subject._togglePlanNode(node);
      expect(subject._expandedNodes.has(node)).toBe(true);
      expect(subject._flattenPlan(node).map((item: any) => item.operation)).toEqual(['root', 'child']);
    });

    it('recursively normalizes MySQL 9.x EXPLAIN JSON v2 query_plan.inputs', () => {
      const subject = page();
      const result = subject._explainNormalizer({
        query: '/* select#1 */ select 1',
        query_plan: {
          operation: 'Limit: 10 row(s)', access_type: 'limit',
          inputs: [{ operation: 'Table scan on c', table_name: 'verify_customers', access_type: 'table', estimated_rows: 200, estimated_total_cost: 20.25 }],
        },
      }, 'mysql');
      expect(result.operation).toBe('Limit: 10 row(s)');
      expect(result.children).toHaveLength(1);
      expect(result.children[0]).toMatchObject({ operation: 'Table scan on c', rows: 200, cost: 20.25 });
      expect(subject._calculateSummary(result)).toMatchObject({ totalCost: 20.25, totalRows: 200 });
      expect(subject._efficiencyGrade(result).grade).toBe('warn');
    });

    it('parses Oracle DBMS_XPLAN text and Predicate Information into a nested tree', () => {
      const subject = page();
      const text = [
        'Oracle 执行计划:', '-----------------------------------------------------------------------',
        '| Id  | Operation                  | Name            | Rows | Bytes | Cost (%CPU)| Time     |',
        '-----------------------------------------------------------------------',
        '|   0 | SELECT STATEMENT           |                 |    2 |   146 |    22  (14)| 00:00:01 |',
        '|*  1 |  HASH JOIN                 |                 |   42 |  2856 |    10   (0)| 00:00:01 |',
        '|*  2 |   TABLE ACCESS FULL        | VERIFY_ORDERS   |   42 |  1848 |     7   (0)| 00:00:01 |',
        '|*  3 |   TABLE ACCESS FULL        | VERIFY_CUSTOMERS|  100 |  2400 |     3   (0)| 00:00:01 |',
        '-----------------------------------------------------------------------',
        'Predicate Information (identified by operation id):', '---------------------------------------------------',
        '   2 - filter("O"."STATUS"=\'PAID\')',
      ].join('\n');
      const result = subject._explainNormalizer({ query_plan: { operation: 'EXPLAIN', text } }, 'oracle');
      expect(result).toMatchObject({ operation: 'SELECT STATEMENT', cost: 22 });
      expect(result.children[0].operation).toBe('HASH JOIN');
      expect(result.children[0].children).toHaveLength(2);
      expect(result.children[0].children[0].details.Predicate).toContain('PAID');
      expect(subject._efficiencyGrade(result).label).toContain('全表扫描');
    });

    it('parses Dameng DM8 numbered indented EXPLAIN text into a nested tree', () => {
      const subject = page();
      const text = [
        '达梦数据库执行计划:',
        '1   #NSET2: [3, 1, 265]',
        '2     #HASH2 INNER JOIN: [2, 15, 265]; KEY(c.CUSTOMER_ID=o.CUSTOMER_ID)',
        '3       #CSCN2: [1, 200, 148]; INDEX1(VERIFY_CUSTOMERS as c)',
        '4       #SSEK2: [1, 3, 4]; IDX_VO_CUST(VERIFY_ORDERS as o)',
      ].join('\n');
      const result = subject._explainNormalizer({ query_plan: { operation: 'EXPLAIN', text } }, 'dameng');
      expect(result).toMatchObject({ operation: '#NSET2', cost: 3 });
      expect(result.children[0].children).toHaveLength(2);
      expect(result.children[0].children[0].rows).toBe(200);
      expect(subject._efficiencyGrade(result).label).toContain('全表扫描');
    });

    it('formats complex SQL without breaking compound JOINs or string literals containing keywords', () => {
      const formatted = page()._formatSqlText(
        `with r as (select c.region from verify_customers c inner join verify_orders o on o.customer_id = c.customer_id where o.remark like '%order or renewal%' and c.status = 'ACTIVE') select r.region, count(*) from r left join verify_order_items i on i.order_id = r.order_id group by r.region order by r.region limit 10`,
      );
      expect(formatted).toContain("'%order or renewal%'");
      expect(formatted).toContain('INNER JOIN verify_orders');
      expect(formatted).toContain('LEFT JOIN verify_order_items');
      expect(formatted).not.toMatch(/LEFT\s*\n\s*JOIN|INNER\s*\n\s*JOIN/);
      expect(formatted).toContain('GROUP BY r.region');
      expect(formatted).toContain('ORDER BY r.region');
    });
  });
});

describe('MAX-549 / #441 completion multiplicity', () => {
  it('returns each alias column once across a large schema, including Chinese names', () => {
    const subject = page();
    subject.schemas = [{ schema: 'app', tables: Array.from({ length: 1000 }, (_, i) => ({
      name: 't' + i, alias: i === 0 ? 'a' : undefined, columns: [{ name: '编号', type: 'int' }],
    })) }];
    expect(subject._sqlCompletions(completionContext('select a.')).options).toEqual([{ label: '编号', type: 'property', detail: 'int' }]);
    expect(subject._sqlCompletions(completionContext('select t')).options.filter((o: any) => o.type === 'keyword')).toHaveLength(1000);
  });
});

describe('MAX-538 / #440 cleanup', () => {
  it('destroys remaining editors once and preserves their current text on repeated cleanup', () => {
    const subject = page();
    const destroy = vi.fn();
    subject.tabs = [{ id: 'one', sql: '', editorView: makeEditor(() => 'select 9', { destroy }) }];
    subject.disconnectedCallback();
    subject.disconnectedCallback();
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(subject.tabs[0]).toMatchObject({ sql: 'select 9', editorView: null });
  });
});

describe('SQL Console connection recovery entry', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('exposes permission-gated reconnect action and reloads schema after reload succeeds', async () => {
    const subject = readyPage({ id: 12, name: 'new-db', db: '', editorView: null });
    subject.tabs[0].error = '[new-db] 实例未连接或重连失败';
    subject.objectsError = '对象目录读取失败（HTTP 503）';

    localStorage.setItem('permissions', JSON.stringify(['instance:view', 'instance:query']));
    expect(subject._canReloadInstance).toBe(false);

    localStorage.setItem('permissions', JSON.stringify(['instance:manage', 'instance:query']));
    expect(subject._canReloadInstance).toBe(true);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = String(input);
      if (u.endsWith('/reload')) return Response.json({ success: true });
      if (u.endsWith('/databases')) return Response.json(['app']);
      if (u.endsWith('/schema-objects')) return Response.json([{ schema: 'app', tables: [] }]);
      return Response.json([]);
    });

    await subject._reconnectSelectedInstance();
    expect(fetchSpy).toHaveBeenCalledWith('/api/database/instances/12/reload', expect.objectContaining({ method: 'POST' }));
    expect(subject.tabs[0].error).toBeNull();
    expect(subject.objectsError).toBe('');
    expect(subject.databases).toEqual(['app']);
    expect(subject.schemas).toEqual([{ schema: 'app', tables: [] }]);
  });

  it('restores _canQuery when an authorized instance and mounted editor exist', () => {
    expect(readyPage({ id: 12, name: 'new-db' })._canQuery).toBe(true);
  });

  it('delegates SQL execution to server classification and transitions 409 NEEDS_APPROVAL to approval submit', async () => {
    const subject = readyPage({ id: 12, name: 'new-db', sql: 'DROP TABLE demo' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = String(input);
      if (u.endsWith('/execute')) return Response.json({ reasonCode: 'NEEDS_APPROVAL', riskLevel: 'high' }, { status: 409 });
      if (u.endsWith('/api/approval/submit')) return Response.json({ request_id: 99, requires_approval: true, risk_level: 'high' });
      return Response.json([]);
    });

    await subject._execute();
    expect(fetchSpy.mock.calls.map(([u]) => String(u))).toEqual(['/api/database/instances/12/execute', '/api/approval/submit']);
    expect(subject.tabs[0].approvalResult).toMatchObject({ request_id: 99, risk_level: 'high', sqlText: 'DROP TABLE demo', sourceInstanceId: 12 });
  });

  it('invalidates stale approval banner on database switch and refuses to confirm drifted SQL/target (P1 #09)', async () => {
    let currentSql = 'DELETE FROM orders WHERE id = 1';
    const subject = readyPage({ id: 12, name: 'new-db', db: 'db_a', sql: currentSql, editorView: makeEditor(() => currentSql) });
    subject.tabs[0].sqlVersion = 1;
    subject.tabs[0].result = { success: true, columns: ['x'], rows: [{ x: 1 }], sourceInstanceId: 12, sourceDatabase: 'db_a' };
    subject.tabs[0].approvalResult = { request_id: 77, risk_level: 'high', sourceInstanceId: 12, sourceDatabase: 'db_a', sqlText: currentSql, targetEpoch: subject._targetEpoch };

    subject._selectDatabase('db_b');
    expect(subject.tabs[0].approvalResult).toBeNull();
    expect(subject.tabs[0].result).toBeNull();

    subject.tabs[0].approvalResult = { request_id: 77, risk_level: 'high', sourceInstanceId: 12, sourceDatabase: 'db_b', sqlText: 'DELETE FROM orders WHERE id = 1', targetEpoch: subject._targetEpoch };
    currentSql = 'DELETE FROM orders WHERE id = 2';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await subject._confirmAndExecuteApproval(77, 'tab-1', 'new-db / db_b');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(subject.tabs[0].approvalResult).toBeNull();
    expect(subject.tabs[0].error).toContain('自动作废');
  });

  it('rejects late results after target switch, surfaces 409 unknown receipt with operationId, and forwards database to EXPLAIN', async () => {
    const subject = readyPage({ id: 12, db: 'db_a', sql: 'SELECT 1' });
    subject.tabs[0].sqlVersion = 1;

    let resolveExec!: (res: Response) => void;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => new Promise<Response>(r => { resolveExec = r; }));
    const execPromise = subject._execute();
    subject._selectDatabase('db_b');
    resolveExec(Response.json({ success: true, columns: ['a'], rows: [{ a: 'from_db_a' }] }));
    await execPromise;
    expect(subject.tabs[0].result).toBeNull();

    fetchSpy.mockResolvedValueOnce(Response.json({ executionState: 'unknown', operationId: 'op-unknown-9001', approvalRequestId: 55, error: '提交阶段断链，状态未知' }, { status: 409 }));
    await subject._execute();
    expect(subject.tabs[0].unknownReceipt).toMatchObject({ operationId: 'op-unknown-9001', approvalRequestId: 55, sqlText: 'SELECT 1' });
    const firstKey = new Headers(fetchSpy.mock.calls[1]?.[1]?.headers).get('Idempotency-Key');
    expect(firstKey).toBeTruthy();

    await subject._execute();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(subject.tabs[0].unknownReceipt?.operationId).toBe('op-unknown-9001');

    subject.tabs[0].unknownReceipt = null;
    fetchSpy.mockResolvedValueOnce(Response.json({ reasonCode: 'OPERATION_ALREADY_EXISTS', operationId: 'op-unknown-9001', state: 'unknown' }, { status: 409 }));
    await subject._execute();
    expect(new Headers(fetchSpy.mock.calls[2]?.[1]?.headers).get('Idempotency-Key')).toBe(firstKey);

    fetchSpy.mockResolvedValueOnce(Response.json({ plan: { query_block: { select_id: 1 } }, db_type: 'mysql' }));
    await subject._fetchExplain();
    const explainUrl = String(fetchSpy.mock.calls.at(-1)?.[0]);
    expect(explainUrl).toContain('/api/database/instances/12/explain?');
    expect(explainUrl).toContain('database=db_b');
  });

  it('tracks multiple unresolved unknown receipts independently across interleaved approvals (Round-4 P1 #09)', async () => {
    const sqlA = 'UPDATE tickets SET archived = 1 WHERE id = 1';
    const sqlB = 'UPDATE tickets SET archived = 2 WHERE id = 2';
    let selection = sqlA;
    const subject = readyPage({ id: 12, name: 'test', sql: sqlA, editorView: makeEditor(() => `${sqlA}; ${sqlB}`, { getSlice: () => selection }) });
    let submitCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
      const u = String(url);
      if (u.endsWith('/execute')) return Response.json({ reasonCode: 'NEEDS_APPROVAL', riskLevel: 'medium', policyEligible: false }, { status: 409 });
      if (u.endsWith('/approval/submit')) return Response.json({ request_id: 20 + (++submitCount), operationId: `op-${submitCount}`, requires_approval: true, risk_level: 'medium' });
      if (u.endsWith('/21/review')) return Response.json({ success: false, operationId: 'op-1', execution_result: { executionState: 'unknown', retryable: false } });
      if (u.endsWith('/22/review')) return Response.json({ success: false, operationId: 'op-2', execution_result: { executionState: 'unknown', retryable: false } });
      return Response.json([]);
    });

    await subject._execute();
    await subject._confirmAndExecuteApproval(21, 'tab-1', 'test / review_a');
    selection = sqlB;
    await subject._execute();
    await subject._confirmAndExecuteApproval(22, 'tab-1', 'test / review_a');
    expect(subject.tabs[0].unknownReceipts.map((r: any) => r.operationId)).toEqual(['op-1', 'op-2']);

    await subject._execute();
    selection = sqlA;
    await subject._execute();
    expect(submitCount).toBe(2);

    subject._dismissUnknownReceipt('tab-1', { operationId: 'op-1' });
    expect(subject.tabs[0].unknownReceipts.map((r: any) => r.operationId)).toEqual(['op-2']);
    selection = sqlB;
    await subject._execute();
    expect(submitCount).toBe(2);
  });

  it('preserves pending unknown receipt and original idempotency key after lost write response across intervening reads (Round-5 P0 #1)', async () => {
    const writeSql = 'INSERT INTO entries (category) VALUES (1)';
    const readSql = 'SELECT 1';
    const write2Sql = 'INSERT INTO entries (category) VALUES (2)';
    let selection = writeSql;
    const doc = `${writeSql}; ${readSql}; ${write2Sql}`;
    const subject = readyPage({ sql: doc, editorView: makeEditor(() => doc, { getSlice: () => selection }) });

    const dispatched: Array<{ sql: string; key: string | null }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, options: any) => {
      if (!String(url).endsWith('/execute')) return Response.json([]);
      const payload = JSON.parse(String(options?.body ?? '{}'));
      const key = new Headers(options?.headers).get('Idempotency-Key');
      dispatched.push({ sql: payload.sql, key });
      if (dispatched.length === 1) throw new TypeError('simulated lost response after SQL commit');
      if (payload.sql === readSql) return Response.json({ success: true, columns: ['a'], rows: [{ a: 1 }], rowCount: 1 });
      if (payload.sql === write2Sql) return Response.json({ success: true, executionState: 'succeeded', operationId: 'op-write-2', auditStatus: 'failed', auditError: 'executed:synthetic event write failure' });
      return Response.json({ reasonCode: 'OPERATION_ALREADY_EXISTS', operationId: 'op-write-1', state: 'succeeded' }, { status: 409 });
    });

    await subject._execute();
    expect(subject.tabs[0].unknownReceipts).toHaveLength(1);
    const firstKey = dispatched[0].key;
    expect(firstKey).toBeTruthy();
    expect(subject.tabs[0].unknownReceipts[0]).toMatchObject({ operationId: `pending:${firstKey}`, idempotencyKey: firstKey, sqlText: writeSql });

    selection = readSql;
    await subject._execute();
    expect(subject.tabs[0].result?.success).toBe(true);
    expect(subject.tabs[0].unknownReceipts).toHaveLength(1);

    selection = writeSql;
    await subject._execute();
    expect(dispatched).toHaveLength(2);
    expect(subject.tabs[0].error).toContain('尚待核实');

    subject._dismissUnknownReceipt('tab-1', { operationId: `pending:${firstKey}` });
    await subject._execute();
    expect(dispatched).toHaveLength(3);
    expect(dispatched[2]).toEqual({ sql: writeSql, key: firstKey });
    expect(subject.tabs[0].unknownReceipts[0]?.operationId).toBe('op-write-1');

    selection = write2Sql;
    await subject._execute();
    expect(subject.tabs[0].result?.success).toBe(true);
    expect(subject.tabs[0].error).toMatch(/审计|回写/);

    const normalWrite = 'INSERT INTO entries (category) VALUES (3)';
    selection = normalWrite;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, options: any) => {
      if (!String(url).endsWith('/execute')) return Response.json([]);
      const payload = JSON.parse(String(options?.body ?? '{}'));
      dispatched.push({ sql: payload.sql, key: new Headers(options?.headers).get('Idempotency-Key') });
      return Response.json({ success: true, executionState: 'succeeded', operationId: `op-${dispatched.length}` });
    });
    await subject._execute();
    await subject._execute();
    const normalKeys = dispatched.filter(d => d.sql === normalWrite).map(d => d.key);
    expect(normalKeys).toHaveLength(2);
    expect(normalKeys[0]).not.toBe(normalKeys[1]);
  });

  it('blocks duplicate writes across default->explicit DB switch, tab restore, mid-flight abort + unrelated doc edit, and isolates per user (Round-6 P0 #1)', async () => {
    const writeSql = 'INSERT INTO entries (category) VALUES (1)';
    let docText = `${writeSql}; SELECT 1`;
    const ed = () => makeEditor(() => docText, { getSlice: () => writeSql });
    let subject = readyPage({ userId: 101, db: '', sql: docText, editorView: ed() });
    subject._saveTabs();

    let executeCalls = 0;
    let firstKey: string | null = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, options: any) => {
      if (String(url).includes('/api/operations')) return Response.json({ operations: [{ id: 'op-server-1', idempotencyKey: firstKey, state: 'succeeded' }] });
      if (!String(url).endsWith('/execute')) return Response.json([]);
      executeCalls += 1;
      firstKey = new Headers(options?.headers).get('Idempotency-Key');
      throw new TypeError('simulated transport drop after commit');
    });

    await subject._execute();
    expect(executeCalls).toBe(1);
    expect(subject.tabs[0].unknownReceipts).toHaveLength(1);

    subject._selectDatabase('review_a');
    await subject._execute();
    expect(executeCalls).toBe(1);

    await subject._checkUnknownReceiptStatus('tab-1', subject.tabs[0].unknownReceipts[0]);
    expect(subject.tabs[0].unknownReceipts[0]).toMatchObject({ operationId: 'op-server-1', checkedState: 'succeeded' });

    const restored = readyPage({ userId: 101, db: '' });
    restored._restoreTabs();
    restored.tabs[0].editorView = ed();
    restored._selectDatabase('review_a');
    expect(restored.tabs[0].unknownReceipts).toHaveLength(1);
    await restored._execute();
    expect(executeCalls).toBe(1);

    const otherUser = readyPage({ userId: 102, db: '' });
    otherUser._restoreTabs();
    expect(otherUser.tabs[0].unknownReceipts ?? []).toHaveLength(0);

    localStorage.clear();
    subject = readyPage({ userId: 101, db: 'review_a', sql: docText, editorView: ed() });
    let abortCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, options: any) => {
      if (!String(url).endsWith('/execute')) return Response.json([]);
      abortCalls += 1;
      subject._selectDatabase('review_b');
      expect(options?.signal?.aborted).toBe(true);
      throw new DOMException('aborted by target switch', 'AbortError');
    });
    await subject._execute();
    expect(abortCalls).toBe(1);
    expect(subject.tabs[0].unknownReceipts).toHaveLength(1);
    docText = `${writeSql}; SELECT 2`;
    subject.tabs[0].sqlVersion = 1;
    subject._selectDatabase('review_a');
    await subject._execute();
    expect(abortCalls).toBe(1);
  });

  it('preserves committed write receipt when unrelated statement is edited mid-flight and allows explicit re-run only after acknowledgement (Round-7 P0-1)', async () => {
    const writeSql = 'INSERT INTO entries (category) VALUES (1)';
    let docText = `${writeSql};\nSELECT 1`;
    const subject = readyPage({ userId: 101, sql: docText, editorView: makeEditor(() => docText, { getSlice: () => writeSql }) });

    let posts = 0;
    const keys: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, options: any) => {
      if (!String(url).endsWith('/execute')) return Response.json([]);
      posts += 1;
      keys.push(new Headers(options?.headers).get('Idempotency-Key') ?? '');
      if (posts === 1) { docText = `${writeSql};\nSELECT 2`; subject.tabs[0].sqlVersion = 2; }
      return Response.json({ success: true, rowCount: 1, operationId: `op-commit-${posts}`, auditStatus: 'recorded' });
    });

    await subject._execute();
    expect(posts).toBe(1);
    expect(subject.tabs[0].result).toMatchObject({ success: true, rowCount: 1, operationId: 'op-commit-1' });
    expect(subject.tabs[0].unknownReceipts).toHaveLength(1);
    expect(subject.tabs[0].unknownReceipts[0]).toMatchObject({ operationId: 'op-commit-1', kind: 'completed_during_context_change', checkedState: 'succeeded' });

    await subject._execute();
    expect(posts).toBe(1);
    expect(subject.tabs[0].error).toContain('op-commit-1');

    subject._dismissUnknownReceipt('tab-1', { operationId: 'op-commit-1' });
    await subject._execute();
    expect(posts).toBe(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('fails closed before dispatching writes when localStorage quota is exhausted while keeping read-only queries operational (Round-7 P0-2)', async () => {
    const writeSql = 'INSERT INTO entries (category) VALUES (1)';
    const readSql = 'SELECT 1';
    let selectedSql = writeSql;
    const subject = readyPage({ userId: 101, sql: `${writeSql}; ${readSql}`, editorView: makeEditor(() => `${writeSql}; ${readSql}`, { getSlice: () => selectedSql }) });

    const origSetItem = Storage.prototype.setItem;
    let quotaFull = true;
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (quotaFull && k.startsWith('slide-sql-pending-receipts:')) throw new DOMException('Quota exceeded', 'QuotaExceededError');
      return origSetItem.call(this, k, v);
    });

    const dispatched: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, options: any) => {
      if (!String(url).endsWith('/execute')) return Response.json([]);
      dispatched.push(JSON.parse(String(options?.body ?? '{}')).sql);
      return Response.json({ success: true, rowCount: 1, columns: ['1'], rows: [{ '1': 1 }], operationId: 'op-ok' });
    });

    await subject._execute();
    expect(dispatched).toEqual([]);
    expect(subject.tabs[0].error).toContain('本地存储空间不足');

    selectedSql = readSql;
    await subject._execute();
    expect(dispatched).toEqual([readSql]);
    expect(subject.tabs[0].result).toMatchObject({ success: true, rowCount: 1 });

    quotaFull = false;
    setSpy.mockRestore();
    selectedSql = writeSql;
    await subject._execute();
    expect(dispatched).toEqual([readSql, writeSql]);
  });

  it('pins caller identity at dispatch and isolates pending receipts across cross-tab account switches (Round-7 P0-3)', async () => {
    localStorage.setItem('token', fakeJwt({ userId: 101 }));
    const writeSql = 'INSERT INTO entries (category) VALUES (1)';
    const subject = readyPage({ sql: writeSql, editorView: makeEditor(() => writeSql, { empty: true }) });

    let user101Key: string | null = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, options: any) => {
      if (!String(url).endsWith('/execute')) return Response.json([]);
      user101Key = new Headers(options?.headers).get('Idempotency-Key');
      localStorage.removeItem('sql-console-tabs');
      localStorage.setItem('token', fakeJwt({ userId: 102 }));
      throw new TypeError('connection dropped after peer account switch');
    });

    await subject._execute();
    expect(user101Key).toBeTruthy();

    const bucket101 = JSON.parse(localStorage.getItem('slide-sql-pending-receipts:101') ?? '{}');
    expect(bucket101.receipts).toHaveLength(1);
    expect(bucket101.receipts[0]).toMatchObject({ idempotencyKey: user101Key, sqlText: writeSql });
    expect(localStorage.getItem('slide-sql-pending-receipts:102')).toBeNull();

    const user102Console = page();
    user102Console.renderRoot = document.createElement('div');
    user102Console._restoreTabs();
    expect(user102Console._pendingStorageKey()).toBe('slide-sql-pending-receipts:102');
    expect(user102Console._readPersistedPendingState().receipts).toEqual([]);
    expect(user102Console.tabs[0]?.unknownReceipts ?? []).toEqual([]);
  });

  it('clears live editor text, target, and disables execution on cross-tab account switch without reload (Round-8 P0-1)', async () => {
    localStorage.setItem('token', fakeJwt({ userId: 101, sessionId: 'sess-101', exp: 1_900_000_000 }));
    const writeSql = 'INSERT INTO entries (category) VALUES (101)';
    const destroySpy = vi.fn();
    const subject = readyPage({ sql: writeSql, editorView: makeEditor(() => writeSql, { empty: true, destroy: destroySpy }) });
    subject._activeCallerSession = subject._captureCallerSession();
    subject._switchTab = vi.fn((id: string) => { subject.activeTabId = id; });

    localStorage.setItem('token', fakeJwt({ userId: 101, sessionId: 'sess-101', exp: 1_900_003_600 }));
    subject._storageBoundaryHandler(new StorageEvent('storage', { key: 'token', newValue: localStorage.getItem('token') }));
    expect(subject.sessionInvalidated).toBe(false);
    expect(subject.selectedId).toBe(101);
    expect(subject.tabs[0]?.sql).toBe(writeSql);

    localStorage.setItem('token', fakeJwt({ userId: 102, sessionId: 'sess-102' }));
    subject._storageBoundaryHandler(new StorageEvent('storage', { key: 'token', newValue: localStorage.getItem('token') }));
    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(subject.sessionInvalidated).toBe(true);
    expect(subject.selectedId).toBe(0);
    expect(subject.selectedDatabase).toBe('');
    expect(subject.instances).toEqual([]);
    expect(subject.tabs).toHaveLength(1);
    expect(subject.tabs[0]?.sql).toBe('');
    expect(subject._canQuery).toBe(false);

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await subject._execute();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('atomically compacts or preserves pre-dispatch receipt under tight quota so reload never loses guard (Round-8 P0-2)', async () => {
    const writeSql = 'INSERT INTO entries (category) VALUES (77)';
    let currentSql = writeSql;
    const subject = readyPage({ sql: writeSql, editorView: makeEditor(() => currentSql, { getSlice: () => writeSql }) });

    const realSetItem = Storage.prototype.setItem;
    let quotaCapBytes = Infinity;
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith('slide-sql-pending-receipts') && v.length > quotaCapBytes) throw new DOMException('QuotaExceededError', 'QuotaExceededError');
      return realSetItem.call(this, k, v);
    });
    try {
      const triggerWrite = (cap: number, suffix: string, opId: string) => {
        vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
          currentSql = `${writeSql}\nSELECT ${suffix}`;
          subject.tabs[0].sql = currentSql;
          subject.tabs[0].sqlVersion += 1;
          quotaCapBytes = cap;
          return Response.json({ success: true, columns: [], rows: [], rowCount: 1, affectedRows: 1, executionTimeMs: 4, operationId: opId });
        });
        return subject._execute();
      };

      await triggerWrite(380, '1', 'op-tight-quota-1');
      const afterTight = JSON.parse(localStorage.getItem(subject._pendingStorageKey()) ?? '{}');
      expect(afterTight.receipts).toHaveLength(1);
      expect(afterTight.receipts[0]).toMatchObject({ kind: 'completed_during_context_change', operationId: 'op-tight-quota-1', sqlText: writeSql });

      localStorage.clear();
      quotaCapBytes = Infinity;
      currentSql = writeSql;
      Object.assign(subject.tabs[0], { sql: writeSql, sqlVersion: 0, unknownReceipt: null, unknownReceipts: [] });
      await triggerWrite(10, '2', 'op-zero-quota-2');
      const afterZero = JSON.parse(localStorage.getItem(subject._pendingStorageKey()) ?? '{}');
      expect(afterZero.receipts).toHaveLength(1);
      expect(afterZero.receipts[0].sqlText).toBe(writeSql);
      expect(afterZero.receipts[0].idempotencyKey).toBeTruthy();
    } finally {
      setSpy.mockRestore();
    }
  });

  it('keeps read-only verification receipt visible after tab close or logout/re-login without restoring old SQL into editor (Round-9 P1-1)', () => {
    const writeSql = 'INSERT INTO entries (category) VALUES (99)';
    localStorage.setItem('token', fakeJwt({ userId: 101, sessionId: 'sess-101' }));
    const subject = readyPage({ tabId: 'tab-orig', sql: writeSql, editorView: null });
    subject._activeCallerSession = subject._captureCallerSession();
    subject._persistUnknownReceipt(makeReceipt({
      operationId: 'pending:key-orphan-1', idempotencyKey: 'key-orphan-1', sqlText: writeSql, tabId: 'tab-orig',
    }), subject._pendingStorageKey());

    subject._switchTab = vi.fn((id: string) => { subject.activeTabId = id; });
    subject._closeTab('tab-orig', true);
    expect(subject.tabs[0]?.sql).toBe('');
    expect(subject._getVisibleUnknownReceipts()).toHaveLength(1);
    expect(subject._getVisibleUnknownReceipts()[0].operationId).toBe('pending:key-orphan-1');

    localStorage.removeItem('sql-console-tabs');
    localStorage.setItem('token', fakeJwt({ userId: 102, sessionId: 'sess-102' }));
    subject._storageBoundaryHandler(new StorageEvent('storage', { key: 'token', newValue: localStorage.getItem('token') }));
    expect(subject._getVisibleUnknownReceipts()).toEqual([]);

    localStorage.setItem('token', fakeJwt({ userId: 101, sessionId: 'sess-101-relogin' }));
    subject.sessionInvalidated = false;
    subject._activeCallerSession = subject._captureCallerSession();
    subject._restoreTabs();
    expect(subject.tabs[0]?.sql).toBe('');
    expect(subject._getVisibleUnknownReceipts()).toHaveLength(1);
    expect(subject._getVisibleUnknownReceipts()[0].idempotencyKey).toBe('key-orphan-1');

    subject._dismissUnknownReceipt(subject.activeTabId, { operationId: 'pending:key-orphan-1', idempotencyKey: 'key-orphan-1' });
    expect(subject._getVisibleUnknownReceipts()).toEqual([]);
  });

  it('queries exact idempotencyKey, preserves known state on HTTP 503, and displays verified state on compact receipts (Round-10 P1-4)', async () => {
    const subject = readyPage({ tabId: 'tab-new', sql: '', editorView: null });
    subject._activeCallerSession = subject._captureCallerSession();
    const receipt = makeReceipt({ operationId: 'pending:key-exact-50', idempotencyKey: 'key-exact-50' });
    subject._persistUnknownReceipt(receipt, subject._pendingStorageKey());

    const urls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
      urls.push(String(url));
      return Response.json({ operations: [{ id: 'op-real-1', idempotencyKey: 'key-exact-50', state: 'succeeded' }] });
    });
    await subject._checkUnknownReceiptStatus('tab-new', receipt);
    expect(urls[0]).toContain('/api/operations?idempotencyKey=key-exact-50');
    const stored = () => JSON.parse(localStorage.getItem(subject._pendingStorageKey()) ?? '{}').receipts[0];
    const afterNormal = stored();
    expect(afterNormal).toMatchObject({ operationId: 'op-real-1', checkedState: 'succeeded' });
    expect(subject._formatReceiptStatusDisplay(afterNormal)).toContain('succeeded');

    fetchSpy.mockResolvedValueOnce(Response.json({ error: 'outage' }, { status: 503 }));
    await subject._checkUnknownReceiptStatus('tab-new', afterNormal);
    const afterOutage = stored();
    expect(afterOutage.checkedState).toBe('succeeded');
    expect(subject._formatReceiptStatusDisplay(afterOutage)).toContain('succeeded');
    expect(subject._formatReceiptStatusDisplay(afterOutage)).toContain('503');

    const compactOnly = subject._compactReceiptForStorage(afterNormal);
    expect(compactOnly.checkedDetail).toBeUndefined();
    expect(compactOnly.checkedState).toBe('succeeded');
    subject._receiptRuntimeStatus = {};
    expect(subject._formatReceiptStatusDisplay(compactOnly)).toContain('succeeded');
    expect(subject._formatReceiptStatusDisplay(compactOnly)).toContain('op-real-1');
    fetchSpy.mockRestore();
  });

  it('drops out-of-order delayed status checks and never downgrades confirmed terminal state (Round-11 P1-4)', async () => {
    const subject = readyPage({ tabId: 'tab-ooo', sql: '', editorView: null });
    subject._activeCallerSession = subject._captureCallerSession();
    const receipt = makeReceipt({ operationId: 'pending:key-ooo-1', idempotencyKey: 'key-ooo-1' });
    subject._persistUnknownReceipt(receipt, subject._pendingStorageKey());

    let resolveFirst!: (res: Response) => void;
    let callCount = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      callCount += 1;
      return callCount === 1
        ? new Promise<Response>(r => { resolveFirst = r; })
        : Promise.resolve(Response.json({ operations: [{ id: 'op-ooo-1', idempotencyKey: 'key-ooo-1', state: 'succeeded' }] }));
    });
    const stored = () => JSON.parse(localStorage.getItem(subject._pendingStorageKey()) ?? '{}').receipts[0];

    const firstPromise = subject._checkUnknownReceiptStatus('tab-ooo', receipt);
    expect(subject._receiptCheckingKeys['key-ooo-1']).toBe(true);
    await subject._checkUnknownReceiptStatus('tab-ooo', receipt);
    const afterSecond = stored();
    expect(afterSecond).toMatchObject({ operationId: 'op-ooo-1', checkedState: 'succeeded' });

    resolveFirst(Response.json({ operations: [{ id: 'op-ooo-1', idempotencyKey: 'key-ooo-1', state: 'running' }] }));
    await firstPromise;
    expect(stored()).toMatchObject({ checkedState: 'succeeded', checkedAt: afterSecond.checkedAt });
    expect(subject._formatReceiptStatusDisplay(stored())).toContain('succeeded');

    fetchSpy.mockResolvedValueOnce(Response.json({ id: 'op-ooo-1', idempotencyKey: 'key-ooo-1', state: 'running' }));
    await subject._checkUnknownReceiptStatus('tab-ooo', stored());
    expect(stored()).toMatchObject({ checkedState: 'succeeded', checkedAt: afterSecond.checkedAt });
    expect(subject._receiptCheckingKeys['key-ooo-1']).toBeUndefined();
    fetchSpy.mockRestore();
  });

  it('never lets a delayed non-terminal reply in tab A overwrite a terminal state persisted by tab B (Round-12 P2)', async () => {
    const pageA = readyPage({ tabId: 'tab-a', sql: '', editorView: null });
    pageA._activeCallerSession = pageA._captureCallerSession();
    const storageKey = pageA._pendingStorageKey();
    const receipt = makeReceipt({ operationId: 'op-xtab-1', idempotencyKey: 'key-xtab-1' });
    pageA._persistUnknownReceipt(receipt, storageKey);

    let resolveDelayedA!: (res: Response) => void;
    let callIdx = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => (++callIdx === 1
      ? Promise.resolve(Response.json({ id: 'op-xtab-1', idempotencyKey: 'key-xtab-1', state: 'running' }))
      : new Promise<Response>(r => { resolveDelayedA = r; })));

    await pageA._checkUnknownReceiptStatus('tab-a', receipt);
    expect(pageA._receiptRuntimeStatus['key-xtab-1']?.checkedState).toBe('running');

    const delayedPromise = pageA._checkUnknownReceiptStatus('tab-a', receipt);
    const persisted = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
    persisted.receipts[0] = { ...persisted.receipts[0], checkedState: 'succeeded', checkedAt: '2026-12-14T08:00:00.000Z', checkedDetail: '服务端状态：succeeded（操作号 op-xtab-1，核实时间 2026-12-14T08:00:00.000Z）' };
    localStorage.setItem(storageKey, JSON.stringify(persisted));

    resolveDelayedA(Response.json({ id: 'op-xtab-1', idempotencyKey: 'key-xtab-1', state: 'running' }));
    await delayedPromise;

    expect(JSON.parse(localStorage.getItem(storageKey) ?? '{}').receipts[0]).toMatchObject({ checkedState: 'succeeded', checkedAt: '2026-12-14T08:00:00.000Z' });
    expect(pageA._receiptRuntimeStatus['key-xtab-1']?.checkedState).toBe('succeeded');
    fetchSpy.mockRestore();
  });

  it('wires safe /workbench returnTo banner, active DB investigations read, and on-demand index diagnostics without auto-polling (#1161)', async () => {
    vi.unstubAllGlobals();
    localStorage.clear();
    history.replaceState({}, '', '/sql-console?instanceId=101&returnTo=%2Fworkbench%3Finvestigation%3Dinv-42');
    const urls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
      const text = String(url);
      urls.push(text);
      if (text.startsWith('/api/investigations?')) return Response.json({ items: [{ id: 'inv-42', title: 'MySQL 主库锁等待飙升', lifecycle: 'open' }], nextCursor: null });
      return Response.json({ instances: [] });
    });

    try {
      const subject = readyPage({ id: 101, name: 'mysql-prod-1', db: 'orders', editorView: null });
      subject.canViewInvestigations = true;
      subject.canViewIndexes = true;
      subject._readUrlContext();
      expect(subject.returnTo).toBe('/workbench?investigation=inv-42');
      expect(subject._isWorkbenchReturnTo).toBe(true);

      for (const bad of ['%2F%2Fevil.invalid%2Fworkbench', '%2Fsettings']) {
        history.replaceState({}, '', `/sql-console?returnTo=${bad}`);
        subject._readUrlContext();
        expect(subject.returnTo).toBe('');
      }

      await subject._loadActiveInvestigations(101, new AbortController().signal);
      expect(urls.some(u => u === '/api/investigations?resource=instance%3A101&state=open&limit=5' || u === '/api/investigations?resource=instance:101&state=open&limit=5')).toBe(true);
      expect(subject.activeInvestigations).toHaveLength(1);
      expect(subject.activeInvestigations[0].id).toBe('inv-42');
      expect(urls.some(u => u.includes('/api/indexes'))).toBe(false);
      expect(subject.indexDialogOpen).toBe(false);

      subject.indexDialogOpen = true;
      subject._clearInMemoryUserState();
      expect(subject.activeInvestigations).toEqual([]);
      expect(subject.indexDialogOpen).toBe(false);
    } finally {
      fetchSpy.mockRestore();
      history.replaceState({}, '', '/');
    }
  });

  describe('SQL Console metadata error semantics (#1260)', () => {
    it.each([
      {
        name: '503 SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE & SOURCE_UNAVAILABLE without raw HTTP 404/503',
        inst: { id: 12, name: 'pg-unreachable', db_type: 'postgresql', host: '10.0.0.12', port: 5432 },
        schemaRes: () => Response.json({ error: '无法获取结构目录，实例未连接', code: 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE' }, { status: 503 }),
        dbRes: () => Response.json({ error: 'SOURCE_UNAVAILABLE' }, { status: 503 }),
        objErr: '对象目录读取失败：实例当前无法直连，请核对目标连通性或驱动配置',
        dbErr: '数据库列表读取失败：实例当前无法直连，请核对目标连通性或驱动配置',
        forbid: ['HTTP 404', 'HTTP 503'],
      },
      {
        name: 'legacy 404 SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE as connection unavailable',
        inst: { id: 12, name: 'oracle-legacy', db_type: 'oracle', host: '10.0.0.13', port: 1521 },
        schemaRes: () => Response.json({ error: '无法获取结构目录，实例未连接', code: 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE' }, { status: 404 }),
        dbRes: () => Response.json({ error: 'SOURCE_UNAVAILABLE' }, { status: 503 }),
        objErr: '对象目录读取失败：实例当前无法直连，请核对目标连通性或驱动配置',
        forbid: ['HTTP 404', '实例不存在'],
      },
      {
        name: '403 permission denial',
        inst: { id: 12, name: 'mysql-1', db_type: 'mysql', host: '10.0.0.14', port: 3306 },
        schemaRes: () => Response.json({ error: '无权访问该实例' }, { status: 403 }),
        dbRes: () => Response.json({ error: '无权访问该实例' }, { status: 403 }),
        objErr: '无权读取对象目录', dbErr: '无权读取数据库列表',
      },
      {
        name: 'true 404 missing instance',
        inst: { id: 12, name: 'mysql-1', db_type: 'mysql', host: '10.0.0.14', port: 3306 },
        schemaRes: () => Response.json({ error: '实例不存在' }, { status: 404 }),
        dbRes: () => Response.json({ error: '实例不存在' }, { status: 404 }),
        objErr: '对象目录读取失败：实例不存在或已删除', dbErr: '数据库列表读取失败：实例不存在或已删除',
      },
      {
        name: '424 source privilege denial & 410 deleted instance',
        inst: { id: 12, name: 'mysql-1', db_type: 'mysql', host: '10.0.0.14', port: 3306 },
        schemaRes: () => Response.json({ error: 'SOURCE_PERMISSION_DENIED' }, { status: 424 }),
        dbRes: () => Response.json({ error: 'INSTANCE_REMOVED', lifecycle_state: 'deleted' }, { status: 410 }),
        objErr: '对象目录读取失败：目标数据库账号缺少访问权限', dbErr: '数据库列表读取失败：实例不存在或已删除',
      },
      {
        name: 'sanitized unknown 500 errors without reflecting raw body',
        inst: { id: 12, name: 'mysql-1', db_type: 'mysql', host: '10.0.0.14', port: 3306 },
        schemaRes: () => new Response('<html>500 secret-stack</html>', { status: 500 }),
        dbRes: () => Response.json({ error: ['pass', 'word=secret'].join('') }, { status: 500 }),
        objErr: '对象目录读取失败（HTTP 500）', dbErr: '数据库列表读取失败（HTTP 500）',
        forbid: ['secret'],
      },
    ])('maps $name', async ({ inst, schemaRes, dbRes, objErr, dbErr, forbid }) => {
      const subject = page();
      subject.instances = [inst];
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const u = String(input);
        if (u.endsWith('/schema-objects')) return schemaRes();
        if (u.endsWith('/databases')) return dbRes();
        return Response.json([]);
      });
      try {
        await subject._selectInstance(12);
        await Promise.resolve();
        expect(subject.objectsError).toBe(objErr);
        if (dbErr) expect(subject.databasesError).toBe(dbErr);
        for (const s of forbid ?? []) {
          expect(subject.objectsError).not.toContain(s);
          if (dbErr) expect(subject.databasesError).not.toContain(s);
        }
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });
});
