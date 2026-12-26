import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeletedMessages } from './deleted-messages.ts';

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    get length() { return data.size; },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => data.set(k, v),
    removeItem: (k: string) => data.delete(k),
    clear: () => data.clear(),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('MAX-638 / #642 cross-tab deletion', () => {
  it('merges distinct deletions, restores without erasing others, and converges on competing ops', () => {
    const a = new DeletedMessages('one'), b = new DeletedMessages('one');
    a.delete('a'); b.delete('b');
    const refreshed = new DeletedMessages('one');
    expect([refreshed.has('a'), refreshed.has('b')]).toEqual([true, true]);
    a.refresh(); b.refresh();
    expect([a.has('b'), b.has('a')]).toEqual([true, true]);

    b.restore('a'); a.delete('c');
    expect([new DeletedMessages('one').has('a'), new DeletedMessages('one').has('b'), new DeletedMessages('one').has('c')]).toEqual([false, true, true]);
    a.refresh(); expect([a.has('a'), a.has('c')]).toEqual([false, true]);

    a.delete('d'); b.restore('d'); a.refresh(); expect(a.has('d')).toBe(false);
    b.delete('d'); a.refresh(); expect(a.has('d')).toBe(true);
  });

  it('reads legacy arrays, ignores malformed legacy JSON, and clears cleanly', () => {
    localStorage.setItem('slide:deleted:one', JSON.stringify(['a', 'b', 42]));
    const a = new DeletedMessages('one'), b = new DeletedMessages('one');
    expect([a.has('a'), a.has('42')]).toEqual([true, false]);
    a.restore('a'); b.delete('c');
    const refreshed = new DeletedMessages('one');
    expect([refreshed.has('a'), refreshed.has('b'), refreshed.has('c')]).toEqual([false, true, true]);
    refreshed.clear();
    const cleared = new DeletedMessages('one');
    for (const k of ['a', 'b', 'c']) expect(cleared.has(k)).toBe(false);

    localStorage.setItem('slide:deleted:two', '{');
    new DeletedMessages('two').delete('a');
    expect(new DeletedMessages('two').has('a')).toBe(true);
  });

  it('isolates session names with separators and retains local state on quota failure', () => {
    const a = new DeletedMessages('a'), b = new DeletedMessages('a:b');
    a.delete('b:c'); b.delete('c'); a.restore('b:c');
    expect([new DeletedMessages('a:b').has('c'), a.handlesStorageKey('slide:deleted-message:a%3Ab:c'), b.handlesStorageKey('slide:deleted-message:a%3Ab:c'), a.handlesStorageKey('slide:deleted:a'), a.handlesStorageKey(null)])
      .toEqual([true, false, true, true, true]);

    const c = new DeletedMessages('quota');
    const set = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    c.delete('a'); c.refresh(); expect(c.has('a')).toBe(true);
    c.restore('a'); c.refresh(); expect(c.has('a')).toBe(false);
    set.mockRestore();
    c.delete('a'); c.refresh(); expect(new DeletedMessages('quota').has('a')).toBe(true);
  });
});
