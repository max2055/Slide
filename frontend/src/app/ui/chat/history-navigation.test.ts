import { describe, expect, it } from 'vitest';
import { buildHistoryTurns, historyWindow } from './history-navigation.ts';

const keyFor = (m: any, i: number) => m.id ?? String(i);

describe('history turn navigation', () => {
  it.each([1, 3, 199, 201])('reaches the first user turn after %i leading messages', (prefix) => {
    const messages = [
      ...Array.from({ length: prefix }, (_, i) => ({ role: i % 2 ? 'toolResult' : 'system', content: 'context' })),
      ...Array.from({ length: 1049 }, (_, i) => ({ id: String(prefix + i), role: i % 2 ? 'assistant' : 'user', content: `Message ${i}` })),
    ];
    let win = historyWindow(buildHistoryTurns(messages, keyFor), messages.length, null);
    const starts = [win.start];
    while (win.start > prefix) {
      expect(win.previous).toBeDefined();
      const earlier = historyWindow(buildHistoryTurns(messages, keyFor), messages.length, win.previous!.key);
      expect(earlier.start).toBeLessThan(win.start);
      expect(earlier.end).toBeGreaterThanOrEqual(win.start);
      win = earlier; starts.push(win.start); expect(starts.length).toBeLessThan(10);
    }
    expect([win.start, win.previous]).toEqual([prefix, undefined]);
  });

  it('offers first user turn from default 250-message window, handles empty histories, and bounds 1200-message windows', () => {
    const msgs250 = Array.from({ length: 250 }, (_, i) => ({ id: String(i), role: i === 0 ? 'system' : i % 2 ? 'user' : 'assistant', content: `Message ${i}` }));
    const turns250 = buildHistoryTurns(msgs250, keyFor);
    expect(historyWindow(turns250, 250, null)).toMatchObject({ start: 49, end: 250, previous: { key: '1' } });
    expect(historyWindow(turns250, 250, '3')).toMatchObject({ start: 3, end: 203, previous: { key: '1' } });
    expect(historyWindow(turns250, 250, '1').previous).toBeUndefined();
    expect(historyWindow([], 0, null)).toMatchObject({ start: 0, end: 0, previous: undefined });
    expect(historyWindow([], 250, null).previous).toBeUndefined();

    const msgs1200 = Array.from({ length: 1200 }, (_, i) => ({ id: String(i), role: i % 2 ? 'assistant' : 'user', content: `Message ${i}` }));
    const turns1200 = buildHistoryTurns(msgs1200, keyFor);
    expect(turns1200).toHaveLength(600);
    expect(historyWindow(turns1200, 1200, null)).toMatchObject({ start: 1000, end: 1200 });
    expect(historyWindow(turns1200, 1200, '10')).toMatchObject({ start: 10, end: 210, next: { key: '210' } });
    expect(historyWindow(turns1200, 1200, '0')).toMatchObject({ start: 0, end: 200, previous: undefined });
    msgs1200.push({ id: '1200', role: 'user', content: 'new unanswered question' });
    expect(historyWindow(buildHistoryTurns(msgs1200, keyFor), 1201, null)).toMatchObject({ start: 1000, end: 1201 });
  });

  it('keeps consecutive user requests separate and excludes tool results and private reasoning', () => {
    const messages = [
      { role: 'system', content: 'policy' }, { role: 'user', id: 'a', content: 'First question' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: 'Visible answer' }] },
      { role: 'toolResult', content: 'secret tool output' }, { role: 'user', id: 'b', content: 'Second question' },
      { role: 'user', id: 'c', content: [{ type: 'image', source: {} }] }, { role: 'assistant', content: 'NO_REPLY' },
    ];
    const turns = buildHistoryTurns(messages, keyFor);
    expect(turns).toEqual([
      { key: 'a', index: 1, question: 'First question', answer: 'Visible answer' },
      { key: 'b', index: 4, question: 'Second question', answer: '' },
      { key: 'c', index: 5, question: '附件消息', answer: '' },
    ]);
    expect(buildHistoryTurns(messages, keyFor)).toBe(turns);
    messages.push({ role: 'user', id: 'd', content: 'New turn' });
    expect(buildHistoryTurns(messages, keyFor)).toHaveLength(4);
  });
});
