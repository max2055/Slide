import { describe, expect, it, vi } from 'vitest';
import type { HertzBeatClient, HertzBeatMonitorDetail, HertzBeatMonitorPage, HertzBeatResult } from './client.js';
import { createDirectHertzBeatReaderCache } from './direct-reader.js';
import { createTier2AlertTargetResolver, hasSafeAlertRuleLabels, parseTier2AlertRuleExpr } from './tier2-alert-resolver.js';

const found = <T,>(data: T): HertzBeatResult<T> => ({ kind: 'found', data });
const mkRule = (id: number, expr: string, labels: Record<string, string> = {}, type = 'realtime_metric') => found({ id, type, expr, labels });
const mkPage = (content: HertzBeatMonitorPage['content'], totalElements: number, totalPages: number, number: number, last: boolean): HertzBeatResult<HertzBeatMonitorPage> =>
  found({ content, totalElements, totalPages, number, size: 100, last });
const mkClient = (overrides: Partial<Pick<HertzBeatClient, 'getAlertRule' | 'getMonitor' | 'listMonitorsPage'>> = {}) => ({
  getAlertRule: vi.fn<HertzBeatClient['getAlertRule']>(async () => ({ kind: 'not_found' })),
  getMonitor: vi.fn<HertzBeatClient['getMonitor']>(async () => ({ kind: 'not_found' })),
  listMonitorsPage: vi.fn<HertzBeatClient['listMonitorsPage']>(async () => ({ kind: 'not_found' })),
  ...overrides,
});

describe('tier2-alert-resolver: parseTier2AlertRuleExpr & hasSafeAlertRuleLabels', () => {
  it('parses valid monitor-scoped and app-scoped realtime_metric Tier 2 expressions', () => {
    expect(parseTier2AlertRuleExpr('equals(__app__,"website") && equals(__metrics__,"summary") && equals(__instance__,"718285945822720") && equals(__available__,"down")'))
      .toEqual({ app: 'website', monitorId: 718285945822720 });
    expect(parseTier2AlertRuleExpr("equals( __app__ , 'Redis' ) && equals(__metrics__, 'memory') && (used_memory > 90 || mem_fragmentation_ratio > 2)"))
      .toEqual({ app: 'redis', monitorId: null });
    expect(parseTier2AlertRuleExpr('equals(__metrics__,"summary") && equals(__app__,"spring_boot3") && equals(__instance__,\'501\') && status == 0'))
      .toEqual({ app: 'spring_boot3', monitorId: 501 });
  });

  it('rejects Tier 1 apps, unsafe app names, and malformed/disjunctive/adversarial expressions fail-closed', () => {
    const rejected = [
      '', null, 'x'.repeat(4097),
      'equals(__app__,"mysql") && equals(__instance__,"501") && equals(__available__,"down")',
      'equals(__app__,"postgresql") && equals(__metrics__,"connection") && total > 10',
      ...['oracle', 'dm', 'linux', 'ubuntu', 'centos', 'huawei_switch', 'snmp_if_mib', '../redis', 'redis/1'].map((a) => `equals(__app__,"${a}") && equals(__available__,"down")`),
      'equals(__app__,"redis") || equals(__app__,"mysql")', 'equals(__app__,"redis") && used > 1 || true',
      'equals(__app__,"redis") && used > 1 or true', 'equals(__app__,"redis") && used > 1 OR true',
      'equals(__app__,"redis") ? true : false', 'equals(__app__,"redis"); true', 'equals(__app__,"redis"), true',
      '!equals(__app__,"redis") && used > 1', 'not equals(__app__,"redis") && used > 1',
      '(equals(__app__,"redis") || equals(__app__,"nginx")) && used > 1', 'equals(__app__,"redis") == false && used > 1',
      'equals(__app__,"redis") && !equals(__instance__,"501")', 'equals(__app__,"redis") && (equals(__instance__,"501") || equals(__instance__,"502"))',
      'equals(__app__,"redis") && equals(__app__,"nginx")', 'equals(__app__,"redis") && equals(__instance__,"501") && equals(__instance__,"502")',
      'equals(__app__,"redis") && equals(__instance__,"0")', 'equals(__app__,"redis") && equals(__instance__,"abc")',
      'equals(__app__,"redis") &&', '&& equals(__app__,"redis")', 'equals(__app__,"redis"', 'equals(__metrics__,"summary") && equals(__available__,"down")',
      'equals(__metrics__,"summary") /* && equals(__app__,"website") && equals(__instance__,"601") && 1 */ && equals(__available__,"down")',
      'equals(__metrics__,"summary") // && equals(__app__,"website") && equals(__instance__,"601")',
      'equals(__metrics__,"summary") ## && equals(__app__,"website") && equals(__instance__,"601")',
      '/* " */ true || true /* " */ && equals(__app__,"website") && equals(__instance__,"601")',
      '` && equals(__app__,"website") && equals(__instance__,"601") && ` != ""',
      '`"` != \'a\' || true && `"` != \'a\' && equals(__app__,"website") && equals(__instance__,"601")',
      'if (true) true else false && equals(__app__,"website") && equals(__instance__,"601")',
      '() -> false && equals(__app__,"website")', '(equals = (a, b) -> true) && equals(__app__,"website")',
      ...['|=', '=', '+=', '<<=', '===', '!==', '|=~', '+=~', '-=~', '&=~', '^=~', '|=^', '+=='].map((op) =>
        `status ${op}${op.endsWith('~') || op.endsWith('^') ? '0' : ' 1'} && equals(__app__,"website")${op === '|=~' ? ' && equals(__instance__,"601")' : ''}`),
      '{ equals(__app__,"website") } && equals(__available__,"down")', 'var x = 1 && equals(__app__,"website")',
      'equals(__app__,"website") && new Object()', 'equals(__app__,"website") && status == "a\nb"', 'equals(__app__,"website") && status\x00 == 1',
      ...['0or', '0Lor', '0x1for', '1.0for', '.5or', '1e2or'].map((t) => `equals(__app__,"website") && equals(__instance__,"601") && ${t} true`),
      'equals(__app__,"website") && 0if (true) true', 'equals(__app__,"website") && "x"or true', 'equals(__app__,"website") && (used > 1)or true',
      '#pragma jexl.strict false\nequals(__app__,"website")', '@silent equals(__app__,"website")',
    ];
    for (const expr of rejected) expect(parseTier2AlertRuleExpr(expr), `expected rejection for: ${String(expr)}`).toBeNull();

    expect(parseTier2AlertRuleExpr('equals(__app__,"website") && equals(__metrics__,"summary") && url =~ "https://example.com/health#frag@1" && responseTime >= 1.5e2 && status != 200 && code == 500')).toEqual({ app: 'website', monitorId: null });
    expect(parseTier2AlertRuleExpr('equals(__app__,"nginx") && ifInOctets <= 0x10 && foo0or >= .5 && path =^ "/api" && suffix =$ ".json"')).toEqual({ app: 'nginx', monitorId: null });
  });

  it('validates alert rule labels against reserved identity override keys', () => {
    for (const ok of [null, undefined, { severity: 'critical', alertname: 'Down' }, [{ name: 'severity', value: 'warning' }]]) expect(hasSafeAlertRuleLabels(ok)).toBe(true);
    for (const bad of [
      { instance: '10.0.0.1:80' }, { __instance__: '501' }, { defineid: '99' }, { __monitor_id__: '501' }, { __app__: 'redis' }, { __source__: 'external' },
      [{ key: '__MONITOR_ID__', value: '501' }], [{ name: 'severity', key: 'instance', value: 'spoofed' }], [{ value: 'missing-key-and-name' }], 'invalid', [null],
    ]) expect(hasSafeAlertRuleLabels(bad)).toBe(false);
  });
});

describe('tier2-alert-resolver: createTier2AlertTargetResolver', () => {
  it('resolves monitor-scoped Tier 2 alert rule with matching monitor detail & instance, caching rule and detail lookups', async () => {
    const client = mkClient({
      getAlertRule: vi.fn(async (id) => mkRule(id, 'equals(__app__,"website") && equals(__metrics__,"summary") && equals(__instance__,"601") && equals(__available__,"down")', { severity: 'critical', alertname: 'Website Down' })),
      getMonitor: vi.fn(async (id): Promise<HertzBeatResult<HertzBeatMonitorDetail>> => found({ monitor: { id, app: 'website', name: 'web-1', instance: '127.0.0.1:59999' }, params: [] })),
    });
    const resolve = createTier2AlertTargetResolver({ client, readCache: createDirectHertzBeatReaderCache() });
    expect(await resolve({ ruleId: 10, instance: '127.0.0.1:59999', app: null }, new Set([9011]))).toEqual({ monitorId: 601, app: 'website' });
    expect(await resolve({ ruleId: 10, instance: '127.0.0.1:59999', app: 'website' }, new Set([9011]))).toEqual({ monitorId: 601, app: 'website' });
    expect(client.getAlertRule).toHaveBeenCalledTimes(1);
    expect(client.getMonitor).toHaveBeenCalledTimes(1);
  });

  it('fails closed on excluded monitor, mismatched instance/app, periodic_metric rule, or identity label override', async () => {
    const rules: Record<number, HertzBeatResult<unknown>> = {
      11: mkRule(11, 'equals(__app__,"website") && equals(__instance__,"9011") && equals(__available__,"down")', { severity: 'critical' }),
      12: mkRule(12, 'equals(__app__,"redis") && equals(__instance__,"602")', {}, 'periodic_metric'),
      13: mkRule(13, 'equals(__app__,"redis") && equals(__instance__,"603")', { instance: 'spoofed' }),
      14: mkRule(14, 'equals(__app__,"redis") && equals(__instance__,"604")'),
    };
    const client = mkClient({
      getAlertRule: vi.fn(async (id) => rules[id] ?? { kind: 'not_found' as const }),
      getMonitor: vi.fn(async (id): Promise<HertzBeatResult<HertzBeatMonitorDetail>> => found({ monitor: { id, app: 'redis', name: 'r1', instance: '10.0.0.4:6379' }, params: [] })),
    });
    const resolve = createTier2AlertTargetResolver({ client });

    expect(await resolve({ ruleId: 11, instance: 'slide.invalid:443', app: null }, new Set([9011]))).toBeNull();
    expect(client.getMonitor).not.toHaveBeenCalled();
    for (const [req, excl] of [
      [{ ruleId: 12, instance: '10.0.0.2:6379', app: null }, new Set<number>()],
      [{ ruleId: 13, instance: '10.0.0.3:6379', app: null }, new Set<number>()],
      [{ ruleId: 14, instance: '10.0.0.4:6379', app: 'nginx' }, new Set<number>()],
      [{ ruleId: 14, instance: '10.0.0.99:6379', app: null }, new Set<number>()],
      [{ ruleId: 14, instance: null, app: null }, new Set<number>()],
    ] as const) expect(await resolve(req, excl)).toBeNull();
  });

  it('resolves app-scoped rules only on unique instance match and fails closed on duplicates, exclusions, or truncated scans', async () => {
    const client = mkClient({
      getAlertRule: vi.fn(async (id) => mkRule(id, `equals(__app__,"${id === 20 ? 'website' : 'nginx'}") && equals(__metrics__,"summary") && equals(__available__,"down")`, { severity: 'critical' })),
      listMonitorsPage: vi.fn(async (opts) => {
        if (opts.app === 'website') {
          return opts.pageIndex === 0
            ? mkPage([{ id: 701, app: 'website', name: 'unique-web', instance: 'unique.example:80' }, { id: 702, app: 'website', name: 'dup-web-1', instance: 'shared.example:443' }, { id: 9011, app: 'website', name: 'plat-probe', instance: 'platform.example:443' }], 4, 2, 0, false)
            : mkPage([{ id: 703, app: 'website', name: 'dup-web-2', instance: 'SHARED.example:443' }], 4, 2, 1, true);
        }
        return mkPage([{ id: 801 + (opts.pageIndex ?? 0), app: 'nginx', name: 'n', instance: '10.0.0.1:80' }], 500, 5, opts.pageIndex ?? 0, false);
      }),
    });
    const resolve = createTier2AlertTargetResolver({ client, maxScanPages: 2 });

    expect(await resolve({ ruleId: 20, instance: 'UNIQUE.example:80', app: null }, new Set([9011]))).toEqual({ monitorId: 701, app: 'website' });
    expect(await resolve({ ruleId: 20, instance: 'shared.example:443', app: null }, new Set([9011]))).toBeNull();
    expect(await resolve({ ruleId: 20, instance: 'platform.example:443', app: null }, new Set([9011]))).toBeNull();
    expect(client.listMonitorsPage).toHaveBeenCalledTimes(2);
    expect(await resolve({ ruleId: 21, instance: '10.0.0.1:80', app: null }, new Set())).toBeNull();
  });

  it('fails closed on multi-page pagination drift (duplicate IDs, shifting totalElements, wrong page.number) and enforces fetch budgets', async () => {
    const driftClient = mkClient({
      getAlertRule: vi.fn(async (id) => mkRule(id, 'equals(__app__,"website") && equals(__available__,"down")')),
      listMonitorsPage: vi.fn(async (opts) => opts.pageIndex === 0
        ? mkPage([{ id: 103, app: 'website', name: 'w3', instance: '10.0.0.3:80' }, { id: 102, app: 'website', name: 'w2', instance: '10.0.0.2:80' }], 3, 2, 0, false)
        : mkPage([{ id: 102, app: 'website', name: 'w2', instance: '10.0.0.2:80' }, { id: 101, app: 'website', name: 'w1', instance: '10.0.0.1:80' }], 4, 2, 1, true)),
    });
    expect(await createTier2AlertTargetResolver({ client: driftClient })({ ruleId: 30, instance: '10.0.0.3:80', app: null }, new Set())).toBeNull();

    const dupIdClient = mkClient({
      getAlertRule: vi.fn(async (id) => mkRule(id, 'equals(__app__,"redis") && equals(__available__,"down")')),
      listMonitorsPage: vi.fn(async (opts) => mkPage([{ id: 201, app: 'redis', name: 'r1', instance: '10.0.0.1:6379' }], 2, 2, opts.pageIndex ?? 0, opts.pageIndex === 1)),
    });
    expect(await createTier2AlertTargetResolver({ client: dupIdClient })({ ruleId: 31, instance: '10.0.0.1:6379', app: null }, new Set())).toBeNull();

    const wrongPageClient = mkClient({
      getAlertRule: vi.fn(async (id) => mkRule(id, 'equals(__app__,"kafka") && equals(__available__,"down")')),
      listMonitorsPage: vi.fn(async () => mkPage([{ id: 301, app: 'kafka', name: 'k1', instance: '10.0.0.1:9092' }], 1, 1, 1, true)),
    });
    expect(await createTier2AlertTargetResolver({ client: wrongPageClient })({ ruleId: 32, instance: '10.0.0.1:9092', app: null }, new Set())).toBeNull();

    const budgetClient = mkClient({
      getAlertRule: vi.fn(async (id) => mkRule(id, `equals(__app__,"redis") && equals(__instance__,"${400 + id}")`)),
      getMonitor: vi.fn(async (id): Promise<HertzBeatResult<HertzBeatMonitorDetail>> => found({ monitor: { id, app: 'redis', name: `r-${id}`, instance: `10.0.0.${id}:6379` }, params: [] })),
    });
    const resolveBudget = createTier2AlertTargetResolver({ client: budgetClient, maxRuleFetches: 1 });
    expect(await resolveBudget({ ruleId: 1, instance: '10.0.0.401:6379', app: null }, new Set())).toEqual({ monitorId: 401, app: 'redis' });
    expect(await resolveBudget({ ruleId: 1, instance: '10.0.0.401:6379', app: null }, new Set())).toEqual({ monitorId: 401, app: 'redis' });
    expect(await resolveBudget({ ruleId: 2, instance: '10.0.0.402:6379', app: null }, new Set())).toBeNull();
    expect(budgetClient.getAlertRule).toHaveBeenCalledTimes(1);
  });
});
