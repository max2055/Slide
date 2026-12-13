import { describe, expect, it } from 'vitest';
import { tb, toJSONSchema, TypeBoxValidationError } from './typebox-schema.js';

describe('typebox-schema validation parity', () => {
  it('enforces strictObject unknown-key rejection while object allows extra keys', () => {
    const strict = tb.strictObject({ a: tb.number().int().positive() });
    expect(strict.safeParse({ a: 1, extra: true }).success).toBe(false);
    expect(strict.parse({ a: 2 })).toEqual({ a: 2 });

    const loose = tb.object({ a: tb.number().int().positive() });
    expect(loose.parse({ a: 3, extra: 'ignored' })).toEqual({ a: 3 });
  });

  it('trims strings before min/max validation and applies defaults', () => {
    const schema = tb.strictObject({
      query: tb.string().trim().min(1).max(10),
      limit: tb.number().int().min(1).max(50).default(20),
    });
    expect(schema.parse({ query: '  hello  ' })).toEqual({ query: 'hello', limit: 20 });
    expect(schema.safeParse({ query: '   ' }).success).toBe(false);
  });

  it('rejects invalid calendar dates on iso.datetime({ precision: 3 })', () => {
    const dt = tb.iso.datetime({ precision: 3 });
    expect(dt.safeParse('2026-12-13T10:20:30.123Z').success).toBe(true);
    expect(dt.safeParse('2026-02-30T10:20:30.123Z').success).toBe(false);
    expect(dt.safeParse('2026-12-13T10:20:30Z').success).toBe(false);
  });

  it('handles coerce.number, uuid, url, refine, extend, and omit immutably', () => {
    const base = tb.strictObject({
      id: tb.uuid(),
      url: tb.url(),
      limit: tb.coerce.number().int().min(1).max(50).default(10),
    });
    const parsed = base.parse({ id: '11111111-1111-4111-8111-111111111111', url: 'https://example.com', limit: '25' });
    expect(parsed.limit).toBe(25);
    expect(base.safeParse({ id: 'bad', url: 'https://example.com' }).success).toBe(false);
    expect(base.safeParse({ id: '11111111-1111-4111-8111-111111111111', url: 'not-a-url' }).success).toBe(false);
    expect(base.safeParse({ id: '11111111-1111-4111-8111-111111111111', url: 'https://example.com', limit: '' }).success).toBe(false);

    const refined = base.omit({ url: true }).extend({ version: tb.number().int().positive().safe() }).refine(v => v.version > 1, 'version > 1');
    expect(refined.safeParse({ id: '11111111-1111-4111-8111-111111111111', version: 1 }).success).toBe(false);
    expect(refined.parse({ id: '11111111-1111-4111-8111-111111111111', version: 2 })).toEqual({
      id: '11111111-1111-4111-8111-111111111111', limit: 10, version: 2,
    });
    expect(() => refined.parse({})).toThrow(TypeBoxValidationError);
  });

  it('emits clean JSON Schema with standard date-time format and additionalProperties: false', () => {
    const schema = tb.strictObject({ at: tb.iso.datetime({ precision: 3 }), count: tb.number().int().min(1) });
    const json = toJSONSchema(schema);
    expect(json).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: {
        at: { type: 'string', format: 'date-time' },
        count: { type: 'integer', minimum: 1 },
      },
    });
  });

  it('rejects prototype-polluting keys in tb.record and preserves chained regex/bounds (HIGH-4)', () => {
    const rec = tb.record(tb.string(), tb.unknown());
    expect(rec.safeParse(JSON.parse('{"__proto__": {"isAdmin": true}}')).success).toBe(false);
    expect(rec.safeParse(JSON.parse('{"constructor": 1}')).success).toBe(false);
    expect(rec.safeParse(JSON.parse('{"prototype": 1}')).success).toBe(false);
    expect(rec.parse({ safe: 1 })).toEqual({ safe: 1 });

    const str = tb.string().min(3).min(2).max(5).max(8).regex(/^abc/i).regex(/def$/);
    expect(str.safeParse('ab').success).toBe(false);
    expect(str.safeParse('abcdef').success).toBe(false);
    expect(tb.string().regex(/^abc/i).regex(/def$/).safeParse('ABCdef').success).toBe(true);
    expect(tb.string().regex(/^abc/i).regex(/def$/).safeParse('ABCxyz').success).toBe(false);
  });
});
