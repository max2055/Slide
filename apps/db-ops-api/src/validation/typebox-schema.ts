import { FormatRegistry, Type, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATETIME_MS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isValidIsoDatetimeMs(v: string): boolean {
  if (!ISO_DATETIME_MS_RE.test(v)) return false;
  const ms = Date.parse(v);
  return Number.isFinite(ms) && new Date(ms).toISOString() === v;
}
function isValidUrl(v: string): boolean { try { new URL(v); return true; } catch { return false; } }

if (!FormatRegistry.Has('uuid')) FormatRegistry.Set('uuid', v => UUID_RE.test(v));
if (!FormatRegistry.Has('uri')) FormatRegistry.Set('uri', isValidUrl);
if (!FormatRegistry.Has('slide-iso-datetime-ms')) FormatRegistry.Set('slide-iso-datetime-ms', isValidIsoDatetimeMs);

export interface ValidationIssue { path: Array<string | number>; message: string; }

export class TypeBoxValidationError extends Error {
  readonly issues: ValidationIssue[];
  constructor(issues: ValidationIssue[]) {
    super(issues.map(i => `${i.path.length ? `${i.path.join('.')}: ` : ''}${i.message}`).join('; ') || 'Validation failed');
    this.name = 'TypeBoxValidationError';
    this.issues = issues;
  }
}

export type SafeParseResult<T> = { success: true; data: T; error?: undefined } | { success: false; error: TypeBoxValidationError; data?: undefined };
type RefineCheck<T> = { fn: (value: T) => boolean; message: string };
const fail = <T>(path: Array<string | number>, message: string): SafeParseResult<T> => ({ success: false, error: new TypeBoxValidationError([{ path, message }]) });
const msgOf = (opts?: { message?: string } | string) => (typeof opts === 'string' ? opts : (opts?.message ?? 'Invalid value'));

export abstract class TbSchema<Output = unknown, Input = Output> {
  readonly _output!: Output;
  readonly _input!: Input;
  readonly isOptional: boolean = false;
  readonly hasDefault: boolean = false;

  abstract toTypeBox(): TSchema;
  abstract _parse(value: unknown, path: Array<string | number>): SafeParseResult<Output>;
  safeParse(value: unknown): SafeParseResult<Output> { return this._parse(value, []); }
  parse(value: unknown): Output { const r = this.safeParse(value); if (!r.success) throw r.error; return r.data; }
  optional(): TbOptional<Output, Input> { return new TbOptional(this); }
  nullable(): TbNullable<Output, Input> { return new TbNullable(this); }
  default(defaultValue: Output): TbDefault<Output, Input> { return new TbDefault(this, defaultValue); }
  refine(fn: (value: Output) => boolean, opts?: { message?: string } | string): TbRefined<Output, Input> { return new TbRefined(this, { fn, message: msgOf(opts) }); }
}

export type TbType<Output = unknown, Input = any> = TbSchema<Output, Input>;
export type TbInfer<S extends TbSchema<any, any>> = S['_output'];
export type TbInput<S extends TbSchema<any, any>> = S['_input'];
export type TbOutput<S extends TbSchema<any, any>> = S['_output'];

class TbOptional<Output, Input> extends TbSchema<Output | undefined, Input | undefined> {
  readonly _optionalOut!: true;
  readonly _optionalIn!: true;
  override readonly isOptional = true;
  constructor(private readonly inner: TbSchema<Output, Input>) { super(); }
  toTypeBox(): TSchema { return Type.Optional(this.inner.toTypeBox()); }
  _parse(v: unknown, path: Array<string | number>): SafeParseResult<Output | undefined> { return v === undefined ? { success: true, data: undefined } : this.inner._parse(v, path); }
}

class TbNullable<Output, Input> extends TbSchema<Output | null, Input | null> {
  constructor(private readonly inner: TbSchema<Output, Input>) { super(); }
  toTypeBox(): TSchema { return Type.Union([this.inner.toTypeBox(), Type.Null()]); }
  _parse(v: unknown, path: Array<string | number>): SafeParseResult<Output | null> { return v === null ? { success: true, data: null } : this.inner._parse(v, path); }
}

class TbDefault<Output, Input> extends TbSchema<Output, Input | undefined> {
  readonly _optionalIn!: true;
  override readonly isOptional = true;
  override readonly hasDefault = true;
  constructor(private readonly inner: TbSchema<Output, Input>, private readonly defaultValue: Output) { super(); }
  toTypeBox(): TSchema { return { ...this.inner.toTypeBox(), default: this.defaultValue }; }
  _parse(v: unknown, path: Array<string | number>): SafeParseResult<Output> { return v === undefined ? { success: true, data: structuredClone(this.defaultValue) } : this.inner._parse(v, path); }
}

class TbRefined<Output, Input, ExtraShape = unknown> extends TbSchema<Output, Input> {
  readonly shape: ExtraShape;
  constructor(private readonly inner: TbSchema<Output, Input>, private readonly check: RefineCheck<Output>) {
    super();
    this.shape = (inner as unknown as { shape: ExtraShape }).shape;
  }
  toTypeBox(): TSchema { return this.inner.toTypeBox(); }
  _parse(v: unknown, path: Array<string | number>): SafeParseResult<Output> {
    const res = this.inner._parse(v, path);
    if (!res.success) return { success: false, error: res.error };
    return this.check.fn(res.data) ? res : fail(path, this.check.message);
  }
}

interface StringConstraints { trim?: boolean; minLength?: number; maxLength?: number; pattern?: string; regexes?: RegExp[]; format?: 'uuid' | 'uri' | 'slide-iso-datetime-ms'; }

class TbString extends TbSchema<string> {
  private readonly schema: TSchema;
  constructor(private readonly c: StringConstraints = {}) {
    super();
    this.schema = Type.String({
      ...(c.minLength !== undefined ? { minLength: c.minLength } : {}),
      ...(c.maxLength !== undefined ? { maxLength: c.maxLength } : {}),
      ...(c.pattern !== undefined ? { pattern: c.pattern } : {}),
      ...(c.format !== undefined ? { format: c.format } : {}),
    });
  }
  private clone(patch: Partial<StringConstraints>): TbString { return new TbString({ ...this.c, ...patch }); }
  trim(): TbString { return this.clone({ trim: true }); }
  min(n: number): TbString { return this.clone({ minLength: this.c.minLength !== undefined ? Math.max(this.c.minLength, n) : n }); }
  max(n: number): TbString { return this.clone({ maxLength: this.c.maxLength !== undefined ? Math.min(this.c.maxLength, n) : n }); }
  length(n: number): TbString { return this.min(n).max(n); }
  regex(re: RegExp): TbString { return this.clone({ pattern: this.c.pattern === undefined && !re.flags ? re.source : this.c.pattern, regexes: [...(this.c.regexes ?? []), re] }); }
  uuid(): TbString { return this.clone({ format: 'uuid' }); }
  url(): TbString { return this.clone({ format: 'uri' }); }
  toTypeBox(): TSchema { return this.schema; }

  _parse(v: unknown, path: Array<string | number>): SafeParseResult<string> {
    if (typeof v !== 'string') return fail(path, 'Expected string');
    const normalized = this.c.trim ? v.trim() : v;
    if (!Value.Check(this.schema, normalized)) return fail(path, [...Value.Errors(this.schema, normalized)][0]?.message ?? 'Invalid string');
    for (const re of this.c.regexes ?? []) { if (!re.test(normalized)) return fail(path, `String does not match pattern ${re.source}`); }
    return { success: true, data: normalized };
  }
}

interface NumberConstraints { coerce?: boolean; int?: boolean; min?: number; max?: number; exclusiveMin?: number; safe?: boolean; }

class TbNumber extends TbSchema<number> {
  private readonly schema: TSchema;
  constructor(private readonly c: NumberConstraints = {}) {
    super();
    const opts = {
      ...(c.min !== undefined ? { minimum: c.min } : {}),
      ...(c.max !== undefined ? { maximum: c.max } : {}),
      ...(c.exclusiveMin !== undefined ? { exclusiveMinimum: c.exclusiveMin } : {}),
    };
    this.schema = c.int ? Type.Integer(opts) : Type.Number(opts);
  }
  private clone(patch: Partial<NumberConstraints>): TbNumber { return new TbNumber({ ...this.c, ...patch }); }
  int(): TbNumber { return this.clone({ int: true }); }
  min(n: number): TbNumber { return this.clone({ min: this.c.min !== undefined ? Math.max(this.c.min, n) : n }); }
  max(n: number): TbNumber { return this.clone({ max: this.c.max !== undefined ? Math.min(this.c.max, n) : n }); }
  positive(): TbNumber { return this.clone(this.c.int ? { min: Math.max(1, this.c.min ?? 1) } : { exclusiveMin: 0 }); }
  nonnegative(): TbNumber { return this.clone({ min: Math.max(0, this.c.min ?? 0) }); }
  safe(): TbNumber { return this.clone({ safe: true, min: Math.max(Number.MIN_SAFE_INTEGER, this.c.min ?? Number.MIN_SAFE_INTEGER), max: Math.min(Number.MAX_SAFE_INTEGER, this.c.max ?? Number.MAX_SAFE_INTEGER) }); }
  finite(): TbNumber { return this; }
  toTypeBox(): TSchema { return this.schema; }

  _parse(v: unknown, path: Array<string | number>): SafeParseResult<number> {
    let num: number;
    if (this.c.coerce) {
      if (typeof v === 'number') num = v;
      else if (typeof v === 'string') num = v.trim() === '' ? Number.NaN : Number(v);
      else return fail(path, 'Expected numeric value');
    } else {
      if (typeof v !== 'number') return fail(path, 'Expected number');
      num = v;
    }
    if (!Number.isFinite(num)) return fail(path, 'Expected finite number');
    if (this.c.int && !Number.isInteger(num)) return fail(path, 'Expected integer');
    if (this.c.safe && !Number.isSafeInteger(num)) return fail(path, 'Expected safe integer');
    if (!Value.Check(this.schema, num)) return fail(path, [...Value.Errors(this.schema, num)][0]?.message ?? 'Invalid number');
    return { success: true, data: num };
  }
}

class TbBoolean extends TbSchema<boolean> {
  private readonly schema = Type.Boolean();
  toTypeBox(): TSchema { return this.schema; }
  _parse(v: unknown, path: Array<string | number>): SafeParseResult<boolean> { return Value.Check(this.schema, v) ? { success: true, data: v } : fail(path, 'Expected boolean'); }
}

class TbUnknown extends TbSchema<unknown> {
  private readonly schema = Type.Unknown();
  toTypeBox(): TSchema { return this.schema; }
  _parse(v: unknown): SafeParseResult<unknown> { return { success: true, data: v }; }
}

class TbLiteral<T extends string | number | boolean> extends TbSchema<T> {
  private readonly schema: TSchema;
  constructor(private readonly literalValue: T) { super(); this.schema = Type.Literal(literalValue); }
  toTypeBox(): TSchema { return this.schema; }
  _parse(v: unknown, path: Array<string | number>): SafeParseResult<T> { return v === this.literalValue ? { success: true, data: v as T } : fail(path, `Expected literal ${JSON.stringify(this.literalValue)}`); }
}

class TbEnum<const T extends readonly [string, ...string[]]> extends TbSchema<T[number]> {
  private readonly allowed: Set<string>;
  private readonly schema: TSchema;
  constructor(private readonly values: T) {
    super();
    this.allowed = new Set(values);
    this.schema = Type.Union(values.map(v => Type.Literal(v)));
  }
  toTypeBox(): TSchema { return this.schema; }
  _parse(v: unknown, path: Array<string | number>): SafeParseResult<T[number]> {
    return typeof v === 'string' && this.allowed.has(v) ? { success: true, data: v as T[number] } : fail(path, `Expected one of ${this.values.join(', ')}`);
  }
}

class TbArray<ItemOut, ItemIn> extends TbSchema<ItemOut[], ItemIn[]> {
  private readonly schema: TSchema;
  constructor(private readonly item: TbSchema<ItemOut, ItemIn>, private readonly bounds: { minItems?: number; maxItems?: number } = {}) {
    super();
    this.schema = Type.Array(item.toTypeBox(), {
      ...(bounds.minItems !== undefined ? { minItems: bounds.minItems } : {}),
      ...(bounds.maxItems !== undefined ? { maxItems: bounds.maxItems } : {}),
    });
  }
  min(n: number): TbArray<ItemOut, ItemIn> { return new TbArray(this.item, { minItems: n, maxItems: this.bounds.maxItems }); }
  max(n: number): TbArray<ItemOut, ItemIn> { return new TbArray(this.item, { minItems: this.bounds.minItems, maxItems: n }); }
  toTypeBox(): TSchema { return this.schema; }

  _parse(v: unknown, path: Array<string | number>): SafeParseResult<ItemOut[]> {
    if (!Array.isArray(v)) return fail(path, 'Expected array');
    if (this.bounds.minItems !== undefined && v.length < this.bounds.minItems) return fail(path, `Expected at least ${this.bounds.minItems} items`);
    if (this.bounds.maxItems !== undefined && v.length > this.bounds.maxItems) return fail(path, `Expected at most ${this.bounds.maxItems} items`);
    const out: ItemOut[] = [];
    for (let i = 0; i < v.length; i++) {
      const parsed = this.item._parse(v[i], [...path, i]);
      if (!parsed.success) return { success: false, error: parsed.error };
      out.push(parsed.data);
    }
    return { success: true, data: out };
  }
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

class TbRecord<K extends string, VOut, VIn> extends TbSchema<Record<K, VOut>, Record<K, VIn>> {
  private readonly schema: TSchema;
  constructor(private readonly keySchema: TbSchema<K>, private readonly valSchema: TbSchema<VOut, VIn>) {
    super();
    this.schema = Type.Record(keySchema.toTypeBox(), valSchema.toTypeBox());
  }
  toTypeBox(): TSchema { return this.schema; }
  _parse(v: unknown, path: Array<string | number>): SafeParseResult<Record<K, VOut>> {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return fail(path, 'Expected record object');
    const out: Record<string, VOut> = {};
    for (const [k, item] of Object.entries(v as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k)) return fail([...path, k], `Forbidden key: ${k}`);
      const pk = this.keySchema._parse(k, [...path, k]);
      if (!pk.success) return { success: false, error: pk.error };
      if (FORBIDDEN_KEYS.has(pk.data)) return fail([...path, pk.data], `Forbidden key: ${pk.data}`);
      const pv = this.valSchema._parse(item, [...path, k]);
      if (!pv.success) return { success: false, error: pv.error };
      Object.defineProperty(out, pk.data, { value: pv.data, enumerable: true, writable: true, configurable: true });
    }
    return { success: true, data: out as Record<K, VOut> };
  }
}

type Shape = Record<string, TbSchema<any, any>>;
type OptionalKeys<S extends Shape> = { [K in keyof S]: S[K] extends { readonly _optionalOut: true } ? K : never }[keyof S];
type ObjectOutput<S extends Shape> = { [K in Exclude<keyof S, OptionalKeys<S>>]: S[K]['_output'] } & { [K in OptionalKeys<S>]?: S[K]['_output'] };
type OptionalInputKeys<S extends Shape> = { [K in keyof S]: S[K] extends { readonly _optionalIn: true } ? K : never }[keyof S];
type ObjectInput<S extends Shape> = { [K in Exclude<keyof S, OptionalInputKeys<S>>]: S[K]['_input'] } & { [K in OptionalInputKeys<S>]?: S[K]['_input'] };
type Prettify<T> = { [K in keyof T]: T[K] } & {};

class TbObject<S extends Shape> extends TbSchema<Prettify<ObjectOutput<S>>, Prettify<ObjectInput<S>>> {
  private readonly schema: TSchema;
  constructor(readonly shape: S, private readonly isStrict: boolean) {
    super();
    const props = Object.fromEntries(Object.entries(shape).map(([k, f]) => [k, f.isOptional ? Type.Optional(f.toTypeBox()) : f.toTypeBox()]));
    this.schema = Type.Object(props, isStrict ? { additionalProperties: false } : {});
  }
  override refine(fn: (value: Prettify<ObjectOutput<S>>) => boolean, opts?: { message?: string } | string): TbRefined<Prettify<ObjectOutput<S>>, Prettify<ObjectInput<S>>, S> {
    return new TbRefined<Prettify<ObjectOutput<S>>, Prettify<ObjectInput<S>>, S>(this, { fn, message: msgOf(opts) });
  }
  strict(): TbObject<S> { return new TbObject(this.shape, true); }
  extend<E extends Shape>(extra: E): TbObject<Omit<S, keyof E> & E> { return new TbObject({ ...this.shape, ...extra } as Omit<S, keyof E> & E, this.isStrict); }
  omit<M extends Partial<Record<keyof S, true>>>(mask: M): TbObject<Omit<S, keyof M>> {
    const next = Object.fromEntries(Object.entries(this.shape).filter(([k]) => !(Object.hasOwn(mask, k) && Boolean((mask as Record<string, unknown>)[k]))));
    return new TbObject(next as Omit<S, keyof M>, this.isStrict);
  }
  toTypeBox(): TSchema { return this.schema; }

  _parse(v: unknown, path: Array<string | number>): SafeParseResult<Prettify<ObjectOutput<S>>> {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return fail(path, 'Expected object');
    const raw = v as Record<string, unknown>;
    if (this.isStrict) {
      const known = new Set(Object.keys(this.shape));
      for (const k of Object.keys(raw)) { if (!known.has(k)) return fail([...path, k], `Unrecognized key: ${k}`); }
    }
    const out: Record<string, unknown> = {};
    for (const [k, field] of Object.entries(this.shape)) {
      const val = Object.hasOwn(raw, k) ? raw[k] : undefined;
      if (val === undefined) {
        if (field.hasDefault) {
          const parsed = field._parse(undefined, [...path, k]);
          if (!parsed.success) return { success: false, error: parsed.error };
          out[k] = parsed.data;
          continue;
        }
        if (field.isOptional) continue;
        return fail([...path, k], 'Required');
      }
      const parsed = field._parse(val, [...path, k]);
      if (!parsed.success) return { success: false, error: parsed.error };
      out[k] = parsed.data;
    }
    return { success: true, data: out as Prettify<ObjectOutput<S>> };
  }
}

function stripTypeBoxSymbols(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripTypeBoxSymbols);
  if (!node || typeof node !== 'object') return node;
  const record = node as Record<string, unknown>;
  if (Array.isArray(record.anyOf) && record.anyOf.length > 0 && record.anyOf.every(b => b && typeof b === 'object' && (b as any).type === 'string' && typeof (b as any).const === 'string')) {
    const { anyOf, ...rest } = record;
    return { ...(stripTypeBoxSymbols(rest) as Record<string, unknown>), type: 'string', enum: anyOf.map(b => (b as any).const) };
  }
  return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, k === 'format' && v === 'slide-iso-datetime-ms' ? 'date-time' : stripTypeBoxSymbols(v)]));
}

export const toJSONSchema = (schema: TbSchema<any, any>): Record<string, unknown> => stripTypeBoxSymbols(schema.toTypeBox()) as Record<string, unknown>;

export const tb = {
  string: () => new TbString(),
  number: () => new TbNumber(),
  boolean: () => new TbBoolean(),
  unknown: () => new TbUnknown(),
  literal: <T extends string | number | boolean>(value: T) => new TbLiteral(value),
  enum: <const T extends readonly [string, ...string[]]>(values: T) => new TbEnum(values),
  array: <O, I>(item: TbSchema<O, I>) => new TbArray(item),
  record: <K extends string, VO, VI>(key: TbSchema<K>, value: TbSchema<VO, VI>) => new TbRecord(key, value),
  object: <S extends Shape>(shape: S) => new TbObject(shape, false),
  strictObject: <S extends Shape>(shape: S) => new TbObject(shape, true),
  uuid: () => new TbString({ format: 'uuid' }),
  url: () => new TbString({ format: 'uri' }),
  iso: { datetime: (_opts?: { precision?: 3 }) => new TbString({ format: 'slide-iso-datetime-ms' }) },
  coerce: { number: () => new TbNumber({ coerce: true }) },
  toJSONSchema,
};
