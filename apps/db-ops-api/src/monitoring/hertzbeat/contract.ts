import { Type, type Static } from '@sinclair/typebox';

const strict = { additionalProperties: false };
const timestamp = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });

const catalogRevision = Type.String({ pattern: '^[a-f0-9]{64}$' });
const metricId = Type.String({ pattern: '^[a-z][a-z0-9.-]{0,63}$' });
export const hertzBeatMetricRanges = {
  '30m': 30 * 60_000,
  '1h': 60 * 60_000,
  '6h': 6 * 60 * 60_000,
  '1d': 24 * 60 * 60_000,
  '1w': 7 * 24 * 60 * 60_000,
  '4w': 28 * 24 * 60 * 60_000,
  '12w': 84 * 24 * 60 * 60_000,
} as const;
const relativeRange = Type.Union([
  Type.Literal('30m'), Type.Literal('1h'), Type.Literal('6h'), Type.Literal('1d'),
  Type.Literal('1w'), Type.Literal('4w'), Type.Literal('12w'),
]);
const nullableTimestamp = Type.Union([timestamp, Type.Null()]);
const nullableString = Type.Union([Type.String(), Type.Null()]);
const available = Type.Literal('available');
const empty = Type.Literal('empty');
const sampleStatus = Type.Union([available, empty, Type.Literal('stale'), Type.Literal('unknown')]);
const sampleCell = Type.Union([Type.Number(), Type.String(), Type.Null()]);

const metricDescription = Type.Object({
  id: metricId,
  label: Type.String(),
  unit: nullableString,
  valueType: Type.Union([Type.Literal('number'), Type.Literal('state')]),
  dimension: Type.Union([Type.Object({ id: Type.String(), label: Type.String() }, strict), Type.Null()]),
  history: Type.Boolean(),
}, strict);

const nativeDisplayGroup = Type.Object({
  id: metricId,
  label: Type.String(),
  columns: Type.Array(Type.Object({
    id: metricId,
    label: Type.String(),
    unit: nullableString,
    type: Type.Union([Type.Literal('number'), Type.Literal('text')]),
    historyMetricId: Type.Optional(metricId),
  }, strict)),
}, strict);

export const hertzBeatMonitorMetadataLimits = { instance: 100, entries: 32, entryName: 128, entryValue: 256, description: 255, cronExpression: 100 };
// The collector uses Spring's six-field cron syntax. Bound the display format
// here; the collector remains responsible for scheduling and numeric ranges.
const cronNumber = '[0-9]{1,2}';
const cronStride = '0*[1-9][0-9]{0,9}';
const cronNames = (names: string) => names.split(' ').map(name =>
  [...name].map(letter => `[${letter}${letter.toLowerCase()}]`).join('')).join('|');
const cronAtom = (value: string) => `(?:\\*|${value}(?:-${value})?)(?:/${cronStride})?`;
const cronList = (atom: string) => `(?:${atom})(?:,(?:${atom}))*`;
const numericCronField = cronList(cronAtom(cronNumber));
const cronMonth = `(?:${cronNumber}|${cronNames('JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC')})`;
const cronWeekday = `(?:[0-7]|${cronNames('SUN MON TUE WED THU FRI SAT')})`;
const cronFields = [
  numericCronField, numericCronField, numericCronField,
  `(?:\\?|${cronList(`${cronAtom(cronNumber)}|L(?:-${cronNumber})?W?|${cronNumber}W`)})`,
  cronList(cronAtom(cronMonth)),
  `(?:\\?|${cronList(`${cronAtom(cronWeekday)}|${cronWeekday}(?:L|#${cronNumber})`)})`,
];
export const HertzBeatMonitorCron = Type.String({
  maxLength: hertzBeatMonitorMetadataLimits.cronExpression,
  pattern: `^(?:@(?:yearly|annually|monthly|weekly|daily|midnight|hourly)|${cronFields.join(' ')})(?![\\s\\S])`,
});
const monitorEntries = Type.Array(Type.Object({
  name: Type.String({ minLength: 1, maxLength: hertzBeatMonitorMetadataLimits.entryName }),
  value: Type.String({ maxLength: hertzBeatMonitorMetadataLimits.entryValue }),
}, strict), { maxItems: hertzBeatMonitorMetadataLimits.entries });
const monitorLocalTime = Type.Union([Type.String({
  pattern: '^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}$',
  description: 'HertzBeat local wall-clock time, with no timezone conversion.',
}), Type.Null()]);

export const HertzBeatMonitorCard = Type.Object({
  id: timestamp,
  name: nullableString,
  intervalSeconds: Type.Union([Type.Integer({ minimum: 10, maximum: 2147483647 }), Type.Null()]),
  cronExpression: Type.Optional(Type.Union([HertzBeatMonitorCron, Type.Null()])),
  status: Type.Union([Type.Literal('up'), Type.Literal('down'), Type.Literal('paused'), Type.Literal('unknown')]),
  instance: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: hertzBeatMonitorMetadataLimits.instance }), Type.Null()])),
  labels: Type.Optional(monitorEntries),
  annotations: Type.Optional(monitorEntries),
  description: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: hertzBeatMonitorMetadataLimits.description }), Type.Null()])),
  createdAt: Type.Optional(monitorLocalTime),
  updatedAt: Type.Optional(monitorLocalTime),
}, strict);

export type HertzBeatMonitorCard = Static<typeof HertzBeatMonitorCard>;

export const HertzBeatSyncStatusSchema = Type.Union([
  Type.Literal('none'),
  Type.Literal('creating'),
  Type.Literal('synced'),
  Type.Literal('remote_missing'),
  Type.Literal('sync_failed'),
]);

export const HertzBeatResourceSummarySchema = Type.Object({
  monitorId: Type.Union([timestamp, Type.Null()]),
  app: nullableString,
  syncStatus: HertzBeatSyncStatusSchema,
  ownership: Type.Union([Type.Literal('managed'), Type.Literal('adopted'), Type.Literal('none')]),
  collectionInterval: Type.Integer({ minimum: 1, maximum: 86_400 }),
  monitorHost: nullableString,
  monitorPort: Type.Union([Type.Integer({ minimum: 1, maximum: 65_535 }), Type.Null()]),
  lastError: nullableString,
}, { ...strict, $id: 'HertzBeatResourceSummary' });
export type HertzBeatResourceSummary = Static<typeof HertzBeatResourceSummarySchema>;

export const HertzBeatCapabilities = Type.Object({
  configured: Type.Optional(Type.Boolean()),
  managedInventory: Type.Optional(Type.Boolean()),
  uiOrigin: Type.Optional(Type.String()),
}, strict);

export const monitoringSummaryMaxResources = 20;
export const HertzBeatMonitoringSummaryQuery = Type.Object({
  ids: Type.Array(timestamp, { minItems: 1, maxItems: monitoringSummaryMaxResources, uniqueItems: true }),
}, strict);
const monitorTaskState = Type.Union([Type.Literal('up'), Type.Literal('down'), Type.Literal('paused'), Type.Literal('unknown')]);
const monitorSampleState = Type.Union([
  Type.Literal('fresh'), Type.Literal('stale'), Type.Literal('empty'), Type.Literal('unknown'),
]);
export const ResourceMonitoringOverview = Type.Object({
  task: Type.Union([Type.Literal('up'), Type.Literal('down'), Type.Literal('paused'), Type.Literal('unbound'), Type.Literal('unknown')]),
  sample: monitorSampleState,
  sampleAt: nullableTimestamp,
  alertCount: Type.Union([Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }), Type.Null()]),
  alertSeverity: Type.Union([Type.Literal('emergency'), Type.Literal('critical'), Type.Literal('warning'), Type.Literal('info'), Type.Null()]),
  alertId: nullableTimestamp,
  alertsPartial: Type.Optional(Type.Literal(true)),
}, strict);
export type ResourceMonitoringOverview = Static<typeof ResourceMonitoringOverview>;

const monitorAlertState = Type.Union([Type.Literal('firing'), Type.Literal('clear'), Type.Literal('unknown')]);
const hertzBeatMonitoringSummaryItem = Type.Object({
  source: Type.Literal('hertzbeat'), id: timestamp, task: monitorTaskState,
  sample: monitorSampleState, sampleAt: nullableTimestamp, alert: monitorAlertState,
}, strict);
export const HertzBeatMonitoringSummary = Type.Object({
  items: Type.Array(Type.Union([
    Type.Object({ source: Type.Literal('none'), id: timestamp }, strict),
    hertzBeatMonitoringSummaryItem,
  ]), { maxItems: monitoringSummaryMaxResources }),
}, strict);
export type HertzBeatMonitoringSummaryItem = Static<typeof hertzBeatMonitoringSummaryItem>;

export const HertzBeatMetricProfile = Type.Object({
  source: Type.Literal('hertzbeat'),
  profileVersion: Type.Literal(1),
  viewerOrigin: Type.Optional(Type.String()),
  metrics: Type.Array(metricDescription),
  groups: Type.Optional(Type.Array(nativeDisplayGroup)),
  catalogRevision: Type.Optional(catalogRevision),
  monitor: Type.Optional(HertzBeatMonitorCard),
}, { ...strict, $id: 'HertzBeatMetricProfile' });

export const HertzBeatMetricQuery = Type.Union([
  Type.Object({ operation: Type.Literal('latest'), metricId }, strict),
  Type.Object({ operation: Type.Literal('latest-group'), metricId, catalogRevision: Type.Optional(catalogRevision) }, strict),
  Type.Object({ operation: Type.Literal('history'), metricId, range: relativeRange, catalogRevision: Type.Optional(catalogRevision) }, strict),
], { $id: 'HertzBeatMetricQuery' });

const metricLatest = Type.Object({
  operation: Type.Literal('latest'),
  status: sampleStatus,
  metricId,
  time: nullableTimestamp,
  staleAfterMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  rows: Type.Array(Type.Object({
    dimension: nullableString,
    value: sampleCell,
  }, strict)),
}, strict);

const groupLatest = Type.Object({
  operation: Type.Literal('latest-group'),
  status: sampleStatus,
  metricId,
  time: nullableTimestamp,
  staleAfterMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  rows: Type.Array(Type.Object({
    dimension: nullableString,
    values: Type.Array(sampleCell),
  }, strict)),
  truncated: Type.Optional(Type.Boolean()),
}, strict);

const metricHistory = Type.Object({
  operation: Type.Literal('history'),
  status: Type.Union([available, empty]),
  metricId,
  series: Type.Array(Type.Object({
    dimension: nullableString,
    points: Type.Array(Type.Object({
      time: timestamp,
      value: Type.Union([Type.Number(), Type.Null()]),
      min: Type.Optional(Type.Number()),
      max: Type.Optional(Type.Number()),
    }, strict)),
  }, strict)),
}, strict);

export const HertzBeatMetricResult = Type.Object({
  code: Type.Literal(0),
  data: Type.Union([metricLatest, groupLatest, metricHistory]),
}, { ...strict, $id: 'HertzBeatMetricResult' });

export type HertzBeatMetricDescription = Static<typeof metricDescription>;
export type HertzBeatMetricQuery = Static<typeof HertzBeatMetricQuery>;
export type HertzBeatMetricLatest = Static<typeof metricLatest>;
export type HertzBeatGroupLatest = Static<typeof groupLatest>;
export type HertzBeatDisplayGroup = Static<typeof nativeDisplayGroup>;
export type HertzBeatMetricHistory = Static<typeof metricHistory>;
export type HertzBeatMetricRange = Static<typeof relativeRange>;

const nonNegInt = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

export const Tier2MonitorLabelSchema = Type.Object({
  key: Type.String({ minLength: 1, maxLength: 64 }),
  value: Type.String({ maxLength: 128 }),
}, strict);

export const Tier2MonitorItemSchema = Type.Object({
  id: timestamp,
  name: Type.String({ maxLength: 120 }),
  app: Type.String({ minLength: 1, maxLength: 64 }),
  category: Type.String({ minLength: 1, maxLength: 64 }),
  instance: Type.Union([Type.String({ maxLength: 200 }), Type.Null()]),
  status: monitorTaskState,
  intervals: Type.Union([Type.Integer({ minimum: 1, maximum: 2147483647 }), Type.Null()]),
  labels: Type.Array(Tier2MonitorLabelSchema, { maxItems: 32 }),
  updatedAt: monitorLocalTime,
}, { ...strict, $id: 'HertzBeatTier2MonitorItem' });

export const HertzBeatTier2CategorySummarySchema = Type.Object({
  category: Type.String({ minLength: 1, maxLength: 64 }),
  total: nonNegInt,
  available: nonNegInt,
  unavailable: nonNegInt,
  paused: nonNegInt,
}, strict);

export const HertzBeatTier2AppSummarySchema = Type.Object({
  app: Type.String({ minLength: 1, maxLength: 64 }),
  category: Type.String({ minLength: 1, maxLength: 64 }),
  total: nonNegInt,
  available: nonNegInt,
  unavailable: nonNegInt,
  paused: nonNegInt,
}, strict);

export const HertzBeatTier2SummarySchema = Type.Object({
  configured: Type.Boolean(),
  total: nonNegInt,
  available: nonNegInt,
  unavailable: nonNegInt,
  paused: nonNegInt,
  categories: Type.Array(HertzBeatTier2CategorySummarySchema),
  apps: Type.Array(HertzBeatTier2AppSummarySchema),
}, { ...strict, $id: 'HertzBeatTier2Summary' });

export const HertzBeatTier2MonitorListSchema = Type.Object({
  configured: Type.Boolean(),
  items: Type.Array(Tier2MonitorItemSchema),
  total: nonNegInt,
  page: nonNegInt,
  pageSize: Type.Integer({ minimum: 1, maximum: 50 }),
  truncated: Type.Boolean(),
}, { ...strict, $id: 'HertzBeatTier2MonitorList' });

export const HertzBeatTier2MonitorMetricsSchema = Type.Object({
  source: Type.Literal('hertzbeat'),
  profileVersion: Type.Literal(1),
  monitor: Tier2MonitorItemSchema,
  groups: Type.Array(nativeDisplayGroup),
  catalogRevision,
}, { ...strict, $id: 'HertzBeatTier2MonitorMetrics' });

export const HertzBeatTier2MetricQuerySchema = Type.Object({
  operation: Type.Literal('latest-group'),
  metricId,
  catalogRevision: Type.Optional(catalogRevision),
}, { ...strict, $id: 'HertzBeatTier2MetricQuery' });

export const HertzBeatTier2MetricResultSchema = Type.Object({
  code: Type.Literal(0),
  data: groupLatest,
}, { ...strict, $id: 'HertzBeatTier2MetricResult' });

export type Tier2MonitorLabel = Static<typeof Tier2MonitorLabelSchema>;
export type Tier2MonitorItem = Static<typeof Tier2MonitorItemSchema>;
export type HertzBeatTier2CategorySummary = Static<typeof HertzBeatTier2CategorySummarySchema>;
export type HertzBeatTier2AppSummary = Static<typeof HertzBeatTier2AppSummarySchema>;
export type HertzBeatTier2Summary = Static<typeof HertzBeatTier2SummarySchema>;
export type HertzBeatTier2MonitorList = Static<typeof HertzBeatTier2MonitorListSchema>;
export type HertzBeatTier2MonitorMetrics = Static<typeof HertzBeatTier2MonitorMetricsSchema>;
export type HertzBeatTier2MetricQuery = Static<typeof HertzBeatTier2MetricQuerySchema>;
export type HertzBeatTier2MetricResult = Static<typeof HertzBeatTier2MetricResultSchema>;
