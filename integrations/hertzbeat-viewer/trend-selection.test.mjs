import assert from 'node:assert/strict';
import { test } from 'node:test';

import { selectHistorySeries, uniqueDimension } from './viewer/trend-selection.ts';

const primary = { dimension: 'primary', points: [{ time: 1, value: 0 }] };
const replica = { dimension: 'replica', points: [{ time: 1, value: 3 }] };
const empty = { dimension: 'empty', points: [{ time: 1, value: null }] };
const duplicate = { dimension: 'primary', points: [{ time: 2, value: null }] };

test('ordinary history shows all series with values and no row fallback', () => {
  assert.deepEqual(selectHistorySeries([primary, replica, empty]), { series: [primary, replica] });
});

test('row history focuses an exact, unique dimension with data, including zero', () => {
  assert.deepEqual(selectHistorySeries([primary, replica], 'primary'), {
    series: [primary], selectedLabel: 'primary',
  });
});

test('missing or ambiguous live dimensions open ordinary history with an explanation', () => {
  const rows = [{ dimension: null }, { dimension: 'primary' }, { dimension: 'primary' }];
  for (const dimension of [null, 'primary']) {
    const requested = uniqueDimension(rows, dimension)?.dimension ?? null;
    const result = selectHistorySeries([primary, replica], requested);
    assert.deepEqual(result.series, [primary, replica]);
    assert.equal(result.selectedLabel, undefined);
    assert.match(result.fallbackMessage, /所选行的维度缺失或重复.*图表显示所有有数据的序列/);
  }
});

test('missing, duplicate or null-only historical matches show the available series and an explanation', () => {
  for (const dimension of ['PRIMARY', 'primary', 'empty']) {
    const result = selectHistorySeries([primary, replica, empty, duplicate], dimension);
    assert.deepEqual(result.series, [primary, replica]);
    assert.equal(result.selectedLabel, undefined);
    assert.match(result.fallbackMessage, /无法唯一匹配.*图表显示所有有数据的序列/);
  }
});

test('row fallback claims a chart only when some series have values', () => {
  const result = selectHistorySeries([empty], 'empty');
  assert.deepEqual(result.series, []);
  assert.equal(result.selectedLabel, undefined);
  assert.equal(result.fallbackMessage, '在所选时间范围内无法唯一匹配该行的有效历史数据。');
});
