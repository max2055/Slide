import { describe, expect, it, vi } from 'vitest';
import type { HertzBeatClient, HertzBeatMonitorDetail, HertzBeatMonitorPage, HertzBeatResult } from './client.js';
import { createDirectHertzBeatReaderCache } from './direct-reader.js';
import {
  createTier2AlertTargetResolver,
  hasSafeAlertRuleLabels,
  parseTier2AlertRuleExpr,
} from './tier2-alert-resolver.js';

describe('tier2-alert-resolver: parseTier2AlertRuleExpr & hasSafeAlertRuleLabels', () => {
  it('parses valid monitor-scoped and app-scoped realtime_metric Tier 2 expressions', () => {
    expect(parseTier2AlertRuleExpr(
      'equals(__app__,"website") && equals(__metrics__,"summary") && equals(__instance__,"718285945822720") && equals(__available__,"down")',
    )).toEqual({ app: 'website', monitorId: 718285945822720 });

    expect(parseTier2AlertRuleExpr(
      "equals( __app__ , 'Redis' ) && equals(__metrics__, 'memory') && (used_memory > 90 || mem_fragmentation_ratio > 2)",
    )).toEqual({ app: 'redis', monitorId: null });

    expect(parseTier2AlertRuleExpr(
      'equals(__metrics__,"summary") && equals(__app__,"spring_boot3") && equals(__instance__,\'501\') && status == 0',
    )).toEqual({ app: 'spring_boot3', monitorId: 501 });
  });

  it('rejects Tier 1 apps, unsafe app names, and malformed/disjunctive/adversarial expressions fail-closed', () => {
    const rejected = [
      '',
      null,
      'x'.repeat(4097),
      // Tier 1 apps must never resolve as Tier 2
      'equals(__app__,"mysql") && equals(__instance__,"501") && equals(__available__,"down")',
      'equals(__app__,"postgresql") && equals(__metrics__,"connection") && total > 10',
      'equals(__app__,"oracle") && equals(__available__,"down")',
      'equals(__app__,"dm") && equals(__available__,"down")',
      'equals(__app__,"linux") && equals(__available__,"down")',
      'equals(__app__,"ubuntu") && equals(__available__,"down")',
      'equals(__app__,"centos") && equals(__available__,"down")',
      'equals(__app__,"huawei_switch") && equals(__available__,"down")',
      'equals(__app__,"snmp_if_mib") && equals(__available__,"down")',
      // Unsafe app identifiers
      'equals(__app__,"../redis") && equals(__available__,"down")',
      'equals(__app__,"redis/1") && equals(__available__,"down")',
      // Top-level disjunction / JEXL `or` / ternary / multi-statement
      'equals(__app__,"redis") || equals(__app__,"mysql")',
      'equals(__app__,"redis") && used > 1 || true',
      'equals(__app__,"redis") && used > 1 or true',
      'equals(__app__,"redis") && used > 1 OR true',
      'equals(__app__,"redis") ? true : false',
      'equals(__app__,"redis"); true',
      'equals(__app__,"redis"), true',
      // Negated, nested, or non-equality identity checks
      '!equals(__app__,"redis") && used > 1',
      'not equals(__app__,"redis") && used > 1',
      '(equals(__app__,"redis") || equals(__app__,"nginx")) && used > 1',
      'equals(__app__,"redis") == false && used > 1',
      'equals(__app__,"redis") && !equals(__instance__,"501")',
      'equals(__app__,"redis") && (equals(__instance__,"501") || equals(__instance__,"502"))',
      // Ambiguous or malformed clauses
      'equals(__app__,"redis") && equals(__app__,"nginx")',
      'equals(__app__,"redis") && equals(__instance__,"501") && equals(__instance__,"502")',
      'equals(__app__,"redis") && equals(__instance__,"0")',
      'equals(__app__,"redis") && equals(__instance__,"abc")',
      'equals(__app__,"redis") &&',
      '&& equals(__app__,"redis")',
      'equals(__app__,"redis"',
      'equals(__metrics__,"summary") && equals(__available__,"down")',
      // JEXL comments (/* */, //, ##) smuggling conjunctions or desynchronizing quotes
      'equals(__metrics__,"summary") /* && equals(__app__,"website") && equals(__instance__,"601") && 1 */ && equals(__available__,"down")',
      'equals(__metrics__,"summary") // && equals(__app__,"website") && equals(__instance__,"601")',
      'equals(__metrics__,"summary") ## && equals(__app__,"website") && equals(__instance__,"601")',
      '/* " */ true || true /* " */ && equals(__app__,"website") && equals(__instance__,"601")',
      // JEXL 3 backtick template literals
      '` && equals(__app__,"website") && equals(__instance__,"601") && ` != ""',
      '`"` != \'a\' || true && `"` != \'a\' && equals(__app__,"website") && equals(__instance__,"601")',
      // Control flow, lambda, blocks, and assignment operators
      'if (true) true else false && equals(__app__,"website") && equals(__instance__,"601")',
      '() -> false && equals(__app__,"website")',
      '(equals = (a, b) -> true) && equals(__app__,"website")',
      'status |= 1 && equals(__app__,"website")',
      'status = 1 && equals(__app__,"website")',
      'status += 1 && equals(__app__,"website")',
      'status <<= 1 && equals(__app__,"website")',
      'status === 1 && equals(__app__,"website")',
      'status !== 1 && equals(__app__,"website")',
      '{ equals(__app__,"website") } && equals(__available__,"down")',
      'var x = 1 && equals(__app__,"website")',
      'equals(__app__,"website") && new Object()',
      'equals(__app__,"website") && status == "a\nb"',
      'equals(__app__,"website") && status\x00 == 1',
      // Numeric literal glued directly to keyword (`or` / `if`)
      'equals(__app__,"website") && equals(__instance__,"601") && 0or true',
      'equals(__app__,"website") && equals(__instance__,"601") && 0Lor true',
      'equals(__app__,"website") && equals(__instance__,"601") && 0x1for true',
      'equals(__app__,"website") && equals(__instance__,"601") && 1.0for true',
      'equals(__app__,"website") && equals(__instance__,"601") && .5or true',
      'equals(__app__,"website") && equals(__instance__,"601") && 1e2or true',
      'equals(__app__,"website") && 0if (true) true',
      'equals(__app__,"website") && "x"or true',
      'equals(__app__,"website") && (used > 1)or true',
      // Compound assignment combined with unary ~ / ==
      'status |=~0 && equals(__app__,"website") && equals(__instance__,"601")',
      'status +=~0 && equals(__app__,"website")',
      'status -=~0 && equals(__app__,"website")',
      'status &=~0 && equals(__app__,"website")',
      'status ^=~0 && equals(__app__,"website")',
      'status |=^0 && equals(__app__,"website")',
      'status +== 1 && equals(__app__,"website")',
      // #pragma and @annotation directives outside quotes
      '#pragma jexl.strict false\nequals(__app__,"website")',
      '@silent equals(__app__,"website")',
    ];
    for (const expr of rejected) {
      expect(parseTier2AlertRuleExpr(expr), `expected rejection for: ${String(expr)}`).toBeNull();
    }

    // Legitimate JEXL comparison operators, numbers (int/float/hex/scientific), and URLs/identifiers with digits continue to work
    expect(parseTier2AlertRuleExpr(
      'equals(__app__,"website") && equals(__metrics__,"summary") && url =~ "https://example.com/health#frag@1" && responseTime >= 1.5e2 && status != 200 && code == 500',
    )).toEqual({ app: 'website', monitorId: null });
    expect(parseTier2AlertRuleExpr(
      'equals(__app__,"nginx") && ifInOctets <= 0x10 && foo0or >= .5 && path =^ "/api" && suffix =$ ".json"',
    )).toEqual({ app: 'nginx', monitorId: null });
  });

  it('validates alert rule labels against reserved identity override keys', () => {
    expect(hasSafeAlertRuleLabels(null)).toBe(true);
    expect(hasSafeAlertRuleLabels(undefined)).toBe(true);
    expect(hasSafeAlertRuleLabels({ severity: 'critical', alertname: 'Down' })).toBe(true);
    expect(hasSafeAlertRuleLabels([{ name: 'severity', value: 'warning' }])).toBe(true);

    expect(hasSafeAlertRuleLabels({ instance: '10.0.0.1:80' })).toBe(false);
    expect(hasSafeAlertRuleLabels({ __instance__: '501' })).toBe(false);
    expect(hasSafeAlertRuleLabels({ defineid: '99' })).toBe(false);
    expect(hasSafeAlertRuleLabels({ __monitor_id__: '501' })).toBe(false);
    expect(hasSafeAlertRuleLabels({ __app__: 'redis' })).toBe(false);
    expect(hasSafeAlertRuleLabels({ __source__: 'external' })).toBe(false);
    expect(hasSafeAlertRuleLabels([{ key: '__MONITOR_ID__', value: '501' }])).toBe(false);
    expect(hasSafeAlertRuleLabels([{ name: 'severity', key: 'instance', value: 'spoofed' }])).toBe(false);
    expect(hasSafeAlertRuleLabels([{ value: 'missing-key-and-name' }])).toBe(false);
    expect(hasSafeAlertRuleLabels('invalid')).toBe(false);
    expect(hasSafeAlertRuleLabels([null])).toBe(false);
  });
});

describe('tier2-alert-resolver: createTier2AlertTargetResolver', () => {
  function mockClient(overrides: Partial<Pick<HertzBeatClient, 'getAlertRule' | 'getMonitor' | 'listMonitorsPage'>> = {}) {
    return {
      getAlertRule: vi.fn<HertzBeatClient['getAlertRule']>(async () => ({ kind: 'not_found' })),
      getMonitor: vi.fn<HertzBeatClient['getMonitor']>(async () => ({ kind: 'not_found' })),
      listMonitorsPage: vi.fn<HertzBeatClient['listMonitorsPage']>(async () => ({ kind: 'not_found' })),
      ...overrides,
    };
  }

  it('resolves monitor-scoped Tier 2 alert rule with matching monitor detail & instance, caching rule and detail lookups', async () => {
    const client = mockClient({
      getAlertRule: vi.fn(async (id: number): Promise<HertzBeatResult<unknown>> => ({
        kind: 'found',
        data: {
          id,
          type: 'realtime_metric',
          expr: 'equals(__app__,"website") && equals(__metrics__,"summary") && equals(__instance__,"601") && equals(__available__,"down")',
          labels: { severity: 'critical', alertname: 'Website Down' },
        },
      })),
      getMonitor: vi.fn(async (id: number): Promise<HertzBeatResult<HertzBeatMonitorDetail>> => ({
        kind: 'found',
        data: {
          monitor: { id, app: 'website', name: 'web-1', instance: '127.0.0.1:59999' },
          params: [],
        },
      })),
    });

    const readCache = createDirectHertzBeatReaderCache();
    const resolve = createTier2AlertTargetResolver({ client, readCache });

    const first = await resolve({ ruleId: 10, instance: '127.0.0.1:59999', app: null }, new Set([9011]));
    const second = await resolve({ ruleId: 10, instance: '127.0.0.1:59999', app: 'website' }, new Set([9011]));
    expect(first).toEqual({ monitorId: 601, app: 'website' });
    expect(second).toEqual({ monitorId: 601, app: 'website' });
    expect(client.getAlertRule).toHaveBeenCalledTimes(1);
    expect(client.getMonitor).toHaveBeenCalledTimes(1);
  });

  it('fails closed on excluded monitor, mismatched instance/app, periodic_metric rule, or identity label override', async () => {
    const client = mockClient({
      getAlertRule: vi.fn(async (id: number): Promise<HertzBeatResult<unknown>> => {
        if (id === 11) {
          return {
            kind: 'found',
            data: {
              id: 11,
              type: 'realtime_metric',
              expr: 'equals(__app__,"website") && equals(__instance__,"9011") && equals(__available__,"down")',
              labels: { severity: 'critical' },
            },
          };
        }
        if (id === 12) {
          return {
            kind: 'found',
            data: {
              id: 12,
              type: 'periodic_metric',
              expr: 'equals(__app__,"redis") && equals(__instance__,"602")',
              labels: {},
            },
          };
        }
        if (id === 13) {
          return {
            kind: 'found',
            data: {
              id: 13,
              type: 'realtime_metric',
              expr: 'equals(__app__,"redis") && equals(__instance__,"603")',
              labels: { instance: 'spoofed' },
            },
          };
        }
        if (id === 14) {
          return {
            kind: 'found',
            data: {
              id: 14,
              type: 'realtime_metric',
              expr: 'equals(__app__,"redis") && equals(__instance__,"604")',
              labels: {},
            },
          };
        }
        return { kind: 'not_found' };
      }),
      getMonitor: vi.fn(async (id: number): Promise<HertzBeatResult<HertzBeatMonitorDetail>> => ({
        kind: 'found',
        data: {
          monitor: { id, app: 'redis', name: 'r1', instance: '10.0.0.4:6379' },
          params: [],
        },
      })),
    });

    const resolve = createTier2AlertTargetResolver({ client });
    // Excluded platform probe monitor #9011 never fetches getMonitor
    expect(await resolve({ ruleId: 11, instance: 'slide.invalid:443', app: null }, new Set([9011]))).toBeNull();
    expect(client.getMonitor).not.toHaveBeenCalled();

    // periodic_metric rejected
    expect(await resolve({ ruleId: 12, instance: '10.0.0.2:6379', app: null }, new Set())).toBeNull();
    // Rule overriding reserved identity label rejected
    expect(await resolve({ ruleId: 13, instance: '10.0.0.3:6379', app: null }, new Set())).toBeNull();
    // Conflicting alert.app rejected
    expect(await resolve({ ruleId: 14, instance: '10.0.0.4:6379', app: 'nginx' }, new Set())).toBeNull();
    // Mismatched monitor.instance rejected
    expect(await resolve({ ruleId: 14, instance: '10.0.0.99:6379', app: null }, new Set())).toBeNull();
    // Missing alert.instance rejected
    expect(await resolve({ ruleId: 14, instance: null, app: null }, new Set())).toBeNull();
  });

  it('resolves app-scoped rules only on unique instance match and fails closed on duplicates, exclusions, or truncated scans', async () => {
    const client = mockClient({
      getAlertRule: vi.fn(async (id: number): Promise<HertzBeatResult<unknown>> => ({
        kind: 'found',
        data: {
          id,
          type: 'realtime_metric',
          expr: `equals(__app__,"${id === 20 ? 'website' : 'nginx'}") && equals(__metrics__,"summary") && equals(__available__,"down")`,
          labels: { severity: 'critical' },
        },
      })),
      listMonitorsPage: vi.fn(async (opts): Promise<HertzBeatResult<HertzBeatMonitorPage>> => {
        if (opts.app === 'website') {
          if (opts.pageIndex === 0) {
            return {
              kind: 'found',
              data: {
                content: [
                  { id: 701, app: 'website', name: 'unique-web', instance: 'unique.example:80' },
                  { id: 702, app: 'website', name: 'dup-web-1', instance: 'shared.example:443' },
                  { id: 9011, app: 'website', name: 'plat-probe', instance: 'platform.example:443' },
                ],
                totalElements: 4,
                totalPages: 2,
                number: 0,
                size: 100,
                last: false,
              },
            };
          }
          return {
            kind: 'found',
            data: {
              content: [
                { id: 703, app: 'website', name: 'dup-web-2', instance: 'SHARED.example:443' },
              ],
              totalElements: 4,
              totalPages: 2,
              number: 1,
              size: 100,
              last: true,
            },
          };
        }
        // Truncated scan (> maxScanPages) for nginx
        return {
          kind: 'found',
          data: {
            content: [{ id: 801 + (opts.pageIndex ?? 0), app: 'nginx', name: 'n', instance: '10.0.0.1:80' }],
            totalElements: 500,
            totalPages: 5,
            number: opts.pageIndex ?? 0,
            size: 100,
            last: false,
          },
        };
      }),
    });

    const resolve = createTier2AlertTargetResolver({ client, maxScanPages: 2 });

    // Unique instance resolves cleanly across 2 pages
    expect(await resolve({ ruleId: 20, instance: 'UNIQUE.example:80', app: null }, new Set([9011])))
      .toEqual({ monitorId: 701, app: 'website' });
    // Duplicate instance across monitors 702 & 703 fails closed
    expect(await resolve({ ruleId: 20, instance: 'shared.example:443', app: null }, new Set([9011]))).toBeNull();
    // Excluded platform probe #9011 fails closed
    expect(await resolve({ ruleId: 20, instance: 'platform.example:443', app: null }, new Set([9011]))).toBeNull();
    // Cached app index reused without extra listMonitorsPage calls for website (2 pages total)
    expect(client.listMonitorsPage).toHaveBeenCalledTimes(2);

    // Truncated scan fails closed
    expect(await resolve({ ruleId: 21, instance: '10.0.0.1:80', app: null }, new Set())).toBeNull();
  });

  it('fails closed on multi-page pagination drift (duplicate IDs, shifting totalElements, wrong page.number) and enforces fetch budgets', async () => {
    // 1. Concurrent insertion during pagination: Page 0 total=3 [103,102], Page 1 total=4 [102,101] -> must fail closed!
    const driftClient = mockClient({
      getAlertRule: vi.fn(async (id: number): Promise<HertzBeatResult<unknown>> => ({
        kind: 'found',
        data: { id, type: 'realtime_metric', expr: 'equals(__app__,"website") && equals(__available__,"down")', labels: {} },
      })),
      listMonitorsPage: vi.fn(async (opts): Promise<HertzBeatResult<HertzBeatMonitorPage>> => {
        if (opts.pageIndex === 0) {
          return {
            kind: 'found',
            data: {
              content: [
                { id: 103, app: 'website', name: 'w3', instance: '10.0.0.3:80' },
                { id: 102, app: 'website', name: 'w2', instance: '10.0.0.2:80' },
              ],
              totalElements: 3, totalPages: 2, number: 0, size: 100, last: false,
            },
          };
        }
        return {
          kind: 'found',
          data: {
            content: [
              { id: 102, app: 'website', name: 'w2', instance: '10.0.0.2:80' },
              { id: 101, app: 'website', name: 'w1', instance: '10.0.0.1:80' },
            ],
            totalElements: 4, totalPages: 2, number: 1, size: 100, last: true,
          },
        };
      }),
    });
    const resolveDrift = createTier2AlertTargetResolver({ client: driftClient });
    expect(await resolveDrift({ ruleId: 30, instance: '10.0.0.3:80', app: null }, new Set())).toBeNull();

    // 2. Duplicate ID across pages with unchanged totalElements -> must fail closed!
    const dupIdClient = mockClient({
      getAlertRule: vi.fn(async (id: number): Promise<HertzBeatResult<unknown>> => ({
        kind: 'found',
        data: { id, type: 'realtime_metric', expr: 'equals(__app__,"redis") && equals(__available__,"down")', labels: {} },
      })),
      listMonitorsPage: vi.fn(async (opts): Promise<HertzBeatResult<HertzBeatMonitorPage>> => ({
        kind: 'found',
        data: {
          content: [{ id: 201, app: 'redis', name: 'r1', instance: '10.0.0.1:6379' }],
          totalElements: 2, totalPages: 2, number: opts.pageIndex ?? 0, size: 100, last: opts.pageIndex === 1,
        },
      })),
    });
    const resolveDupId = createTier2AlertTargetResolver({ client: dupIdClient });
    expect(await resolveDupId({ ruleId: 31, instance: '10.0.0.1:6379', app: null }, new Set())).toBeNull();

    // 3. Wrong page.number returned by upstream -> must fail closed!
    const wrongPageClient = mockClient({
      getAlertRule: vi.fn(async (id: number): Promise<HertzBeatResult<unknown>> => ({
        kind: 'found',
        data: { id, type: 'realtime_metric', expr: 'equals(__app__,"kafka") && equals(__available__,"down")', labels: {} },
      })),
      listMonitorsPage: vi.fn(async (): Promise<HertzBeatResult<HertzBeatMonitorPage>> => ({
        kind: 'found',
        data: {
          content: [{ id: 301, app: 'kafka', name: 'k1', instance: '10.0.0.1:9092' }],
          totalElements: 1, totalPages: 1, number: 1, size: 100, last: true,
        },
      })),
    });
    const resolveWrongPage = createTier2AlertTargetResolver({ client: wrongPageClient });
    expect(await resolveWrongPage({ ruleId: 32, instance: '10.0.0.1:9092', app: null }, new Set())).toBeNull();

    // 4. Per-tick maxRuleFetches budget caps distinct upstream rule calls while cached rules still resolve
    const budgetClient = mockClient({
      getAlertRule: vi.fn(async (id: number): Promise<HertzBeatResult<unknown>> => ({
        kind: 'found',
        data: { id, type: 'realtime_metric', expr: `equals(__app__,"redis") && equals(__instance__,"${400 + id}")`, labels: {} },
      })),
      getMonitor: vi.fn(async (id: number): Promise<HertzBeatResult<HertzBeatMonitorDetail>> => ({
        kind: 'found',
        data: { monitor: { id, app: 'redis', name: `r-${id}`, instance: `10.0.0.${id}:6379` }, params: [] },
      })),
    });
    const resolveBudget = createTier2AlertTargetResolver({ client: budgetClient, maxRuleFetches: 1 });
    expect(await resolveBudget({ ruleId: 1, instance: '10.0.0.401:6379', app: null }, new Set())).toEqual({ monitorId: 401, app: 'redis' });
    // Cached rule #1 still resolves without consuming extra fetch budget
    expect(await resolveBudget({ ruleId: 1, instance: '10.0.0.401:6379', app: null }, new Set())).toEqual({ monitorId: 401, app: 'redis' });
    // Distinct rule #2 exceeds maxRuleFetches=1 -> fails closed without calling getAlertRule again
    expect(await resolveBudget({ ruleId: 2, instance: '10.0.0.402:6379', app: null }, new Set())).toBeNull();
    expect(budgetClient.getAlertRule).toHaveBeenCalledTimes(1);
  });
});
