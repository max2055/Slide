import { describe, it, expect } from 'vitest';
import { normalizeThinkingOptionValue, formatInheritedThinkingLabel, formatThinkingOverrideLabel } from './thinking-labels.ts';

describe('98-T1-REQ-B: thinking-labels formatters', () => {
  it('normalizeThinkingOptionValue handles known, unknown, null, and undefined inputs', () => {
    expect(normalizeThinkingOptionValue('low')).toBeTypeOf('string');
    expect(normalizeThinkingOptionValue('low').length).toBeGreaterThan(0);
    for (const v of ['some-random-value', null as unknown as string, undefined as unknown as string]) {
      expect(normalizeThinkingOptionValue(v)).toBeTypeOf('string');
    }
  });

  it.each([
    [null, 'Off'], [undefined, 'Off'], ['', 'Off'], ['off', 'Off'], ['OFF', 'Off'], ['  off  ', 'Off'],
    ['low', 'Inherited: low'], ['  Low  ', 'Inherited: low'],
  ])('formatInheritedThinkingLabel(%j) -> %j', (input, expected) => {
    expect(formatInheritedThinkingLabel(input)).toBe(expected);
  });

  it.each([
    ['', undefined, 'Off'], ['off', undefined, 'Off'], ['OFF', undefined, 'Off'], ['  OFF  ', undefined, 'Off'],
    ['medium', 'Medium thinks', 'Override: Medium thinks'], ['low', '  Low Thinks  ', 'Override: Low Thinks'],
    ['high', null, 'Override: high'], ['high', undefined, 'Override: high'], ['high', '', 'Override: high'],
  ])('formatThinkingOverrideLabel(%j, %j) -> %j', (val, label, expected) => {
    expect(formatThinkingOverrideLabel(val, label)).toBe(expected);
  });
});
