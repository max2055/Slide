import { describe, expect, it } from 'vitest';
import { parseInlineDirectives } from './directive-tags.ts';
import { normalizeMessage } from '../../ui/chat/message-normalizer.ts';
import { toSanitizedMarkdownHtml } from '../../ui/markdown.ts';

describe('MAX-632 / #634 whitespace preservation', () => {
  it.each([
    'SELECT  *  FROM t;  \n\n\nnext  ', 'use `SELECT  *` now  ', '```sql\nSELECT  *  FROM t;  \n\n\n',
    '~~~sql\nSELECT  *  FROM t;  \n', '    SELECT  *  \n\tFROM t  ', 'unknown [[literal]]  \n\n\ntext  ',
    'a\r\n\r\n\r\nb  ', 'use `media:`  \n\n\nnext  ', '```sql\nMEDIA: fixture.png  \n\n\n',
  ])('preserves ordinary text byte for byte: %j', text => {
    expect(parseInlineDirectives(text).text).toBe(text);
    expect(normalizeMessage({ role: 'assistant', content: text }).content).toEqual([{ type: 'text', text }]);
  });

  it('strips reply tags cleanly while preserving surrounding lines and opt-out whitespace', () => {
    expect(parseInlineDirectives('hello  [[reply_to:123]]  world  \n\n\n`SELECT  *`  ')).toMatchObject({
      text: 'hello world  \n\n\n`SELECT  *`  ', replyToId: '123', hasReplyTag: true,
    });
    expect(parseInlineDirectives('[[reply_to_current]]\nSELECT  *  \n\n\n').text).toBe('SELECT  *  \n\n\n');
    const raw = ' [[reply_to_current]]  `SELECT  *`  \n\n\n';
    expect(parseInlineDirectives(raw, { stripReplyTags: false }).text).toBe(raw);
  });
});

describe('MAX-705 / #1030 literal reply tags in code and Markdown boundaries', () => {
  const example = '[[reply_to:example]]';
  const wanted = { kind: 'id', id: 'wanted' };
  const normalize = (content: string) => normalizeMessage({ role: 'assistant', content });

  it.each([
    '示例 `  [[reply_to_current]]  [[reply_to:literal]]  `  \n\n',
    '``  [[reply_to_current]]  `one`  [[reply_to:literal]]  ``',
    '```text\r\n  [[reply_to_current]]  \r\n\r\n  [[reply_to:literal]]\t\r\n```  \r\n',
    '~~~text\n\t[[reply_to_current]]  \n  [[reply_to:literal]]  \n~~~\n',
    '```text\n  [[reply_to:literal]]  \n\n  [[reply_to_current]]\t',
    '~~~~text\n~~~\n  [[reply_to:literal]]  \n\n  [[reply_to_current]]\t',
  ])('preserves literal tags in code regions: %j', text => {
    expect(parseInlineDirectives(text, { currentMessageId: 'current' })).toMatchObject({ text, hasReplyTag: false, replyToCurrent: false });
    expect(parseInlineDirectives(text).replyToId).toBeUndefined();
    const m = normalize(text);
    expect([m.content, m.replyTarget]).toEqual([[{ type: 'text', text }], undefined]);
  });

  it('handles real directives around code regions, unmatched/escaped backticks, and current-message resolution', () => {
    const closed = '```text\r\n  [[reply_to_current]]\t\r\n```  \r\n';
    const prose = '说明  `  [[reply_to:example]]  `  \n\n';
    const open = '~~~text\n  [[reply_to:open]]\t';
    const text = `[[reply_to:first]]\r\n${closed}[[reply_to:last]]\r\n${prose}${open}`;
    const cleaned = closed + prose + open;
    expect(parseInlineDirectives(text)).toMatchObject({ text: cleaned, hasReplyTag: true, replyToId: 'last', replyToExplicitId: 'last', replyToCurrent: false });
    expect(parseInlineDirectives(text, { stripReplyTags: false })).toMatchObject({ text, replyToExplicitId: 'last', replyToCurrent: false });
    expect(normalizeMessage({ role: 'assistant', content: [{ type: 'text', text }] })).toMatchObject({ content: [{ type: 'text', text: cleaned }], replyTarget: { kind: 'id', id: 'last' } });

    const ex = '`[[reply_to:example]]`', currText = `说明  [[reply_to_current]]  ${ex}  `;
    expect(parseInlineDirectives(currText, { currentMessageId: ' current ' })).toMatchObject({ text: `说明 ${ex}  `, hasReplyTag: true, replyToId: 'current', replyToCurrent: true });
    expect(normalize(currText)).toMatchObject({ replyTarget: { kind: 'current' } });

    expect(parseInlineDirectives('开头 `` [[reply_to:real]] `  结尾')).toMatchObject({ text: '开头 `` `  结尾', replyToId: 'real' });
    const triple = '```  [[reply_to:example]]  ```';
    expect(parseInlineDirectives(`${triple}  [[reply_to:real]]  说明`)).toMatchObject({ text: `${triple} 说明`, replyToId: 'real' });
    for (const prefix of ['\\`', '`开头\r\n\r\n']) {
      expect(parseInlineDirectives(`${prefix}说明 [[reply_to:real]] 结尾\``)).toMatchObject({ text: `${prefix}说明 结尾\``, replyToId: 'real' });
    }
  });

  it('follows Markdown heading, multiline code span, table cell, and quoted fence boundaries', () => {
    const heading = '# 标题 `\n正文 [[reply_to:wanted]] `  ';
    expect(toSanitizedMarkdownHtml(heading)).not.toContain('<code>');
    expect(normalize(heading)).toMatchObject({ content: [{ type: 'text', text: '# 标题 `\n正文 `  ' }], replyTarget: wanted });

    const code = '讲义 `示例\r\n' + example + '`', multi = code + ' [[reply_to:wanted]] 正文';
    expect(toSanitizedMarkdownHtml(multi)).toContain('<code>示例 ' + example + '</code>');
    expect(normalize(multi)).toMatchObject({ content: [{ type: 'text', text: code + ' 正文' }], replyTarget: wanted });

    const table = '| ` | [[reply_to:wanted]] ` | `' + example + '` |\n| --- | --- | --- |';
    expect(toSanitizedMarkdownHtml(table).match(/<code>/g)).toHaveLength(1);
    expect(normalize(table)).toMatchObject({ content: [{ type: 'text', text: '| ` | ` | `' + example + '` |\n| --- | --- | --- |' }], replyTarget: wanted });

    const quote = '> ~~~text\r\n>   ' + example + '\t  \r\n> ~~~\r\n\r\n', qSrc = quote + '[[reply_to:wanted]]\r\n正文';
    expect(toSanitizedMarkdownHtml(qSrc)).toContain('  ' + example + '\t  ');
    expect(normalize(qSrc)).toMatchObject({ content: [{ type: 'text', text: quote + '正文' }], replyTarget: wanted });

    const unclosed = '> ~~~text\n>   ' + example + '\t  \n';
    expect(toSanitizedMarkdownHtml(unclosed)).toContain(example + '</code>');
    const mUnclosed = normalize(unclosed);
    expect([mUnclosed.content, mUnclosed.replyTarget]).toEqual([[{ type: 'text', text: unclosed }], undefined]);
  });
});
