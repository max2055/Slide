import { describe, it, expect, vi } from 'vitest';
import { pushUniqueTrimmedSelectOption, type SelectOption } from './select-options.ts';

describe('98-T1-REQ-A: pushUniqueTrimmedSelectOption', () => {
  it('adds trimmed unique values, skips empty/whitespace/case-insensitive duplicates, and passes trimmed value to labelForValue', () => {
    const options: SelectOption[] = [], seen = new Set<string>();
    const labelForValue = vi.fn((v: string) => v.toUpperCase());
    pushUniqueTrimmedSelectOption(options, seen, '  hello  ', labelForValue);
    expect(options).toEqual([{ value: 'hello', label: 'HELLO' }]);
    expect(seen.has('hello')).toBe(true);
    expect(labelForValue).toHaveBeenCalledWith('hello');

    for (const blank of ['', '  ']) pushUniqueTrimmedSelectOption(options, seen, blank, (v) => v);
    pushUniqueTrimmedSelectOption(options, seen, 'Hello', (v) => v);
    pushUniqueTrimmedSelectOption(options, seen, '  Hello World  ', (v) => v);
    pushUniqueTrimmedSelectOption(options, seen, 'hello world', (v) => v);
    expect(options).toEqual([{ value: 'hello', label: 'HELLO' }, { value: 'Hello World', label: 'Hello World' }]);

    const multi: SelectOption[] = [], multiSeen = new Set<string>();
    for (const item of ['alpha', 'beta', 'gamma']) pushUniqueTrimmedSelectOption(multi, multiSeen, item, (v) => `label-${v}`);
    expect(multi).toEqual([{ value: 'alpha', label: 'label-alpha' }, { value: 'beta', label: 'label-beta' }, { value: 'gamma', label: 'label-gamma' }]);
  });
});
