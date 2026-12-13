import { FormatRegistry, Type, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATETIME_MS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isValidIsoDatetimeMs(value: string): boolean {
  if (!ISO_DATETIME_MS_RE.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function isValidUrl(value: string): boolean {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

if (!FormatRegistry.Has('uuid')) {
  FormatRegistry.Set('uuid', v => UUID_RE.test(v));
}
if (!FormatRegistry.Has('uri')) {
  FormatRegistry.Set('uri', isValidUrl);
}
if (!FormatRegistry.Has('slide-iso-datetime-ms')) {
  FormatRegistry.Set('slide-iso-datetime-ms', isValidIsoDatetimeMs);
}

export interface ValidationIssue {
  path: Array<string | number>;
  message: string;
}

export class TypeBoxValidationError extends Error {
  readonly issues: ValidationIssue[];
  constructor(issues: ValidationIssue[]) {
    super(issues.map(i => `${i.path.length ? `${i.path.join('.')}: ` : ''}${i.message}`).join('; ') || 'Validation failed');
    this.name = 'TypeBoxValidationError';
    this.issues = issues;
  }
}

export type SafeParseResult<T> =
  | { success: true; data: T; error?: undefined }
  | { success: false; error: TypeBoxValidationError; data?: undefined };

type RefineCheck<T> = { fn: (value: T) => boolean; message: string };

export abstract class TbSchema<Output = unknown, Input = Output> {
  declare readonly _output: Output;
  declare readonly _input: Input;
  readonly isOptional: boolean = false;
  readonly hasDefault: boolean = false;

  abstract toTypeBox(): TSchema;
  abstract _parse(value: unknown, path: Array<string | number>): SafeParseResult<Output>;

  safeParse(value: unknown): SafeParseResult<Output> {
    return this._parse(value, []);
  }

  parse(value: unknown): Output {
    const result = this.safeParse(value);
    if (!result.success) throw result.error;
    return result.data;
  }

  optional(): TbOptional<Output, Input> {
    return new TbOptional(this);
  }

  nullable(): TbNullable<Output, Input> {
    return new TbNullable(this);
  }

  default(defaultValue: Output): TbDefault<Output, Input> {
    return new TbDefault(this, defaultValue);
  }

  refine(fn: (value: Output) => boolean, opts?: { message?: string } | string): TbRefined<Output, Input> {
    const message = typeof opts === 'string' ? opts : (opts?.message ?? 'Invalid value');
    return new TbRefined(this, { fn, message });
  }
}

export type TbType<Output = unknown, Input = any> = TbSchema<Output, Input>;
export type TbInfer<S extends TbSchema<any, any>> = S['_output'];
export type TbInput<S extends TbSchema<any, any>> = S['_input'];
export type TbOutput<S extends TbSchema<any, any>> = S['_output'];

function fail<T>(path: Array<string | number>, message: string): SafeParseResult<T> {
  return { success: false, error: new TypeBoxValidationError([{ path, message }]) };
}

class TbOptional<Output, Input> extends TbSchema<Output | undefined, Input | undefined> {
  declare readonly _optionalOut: true;
  declare readonly _optionalIn: true;
  override readonly isOptional = true;
  constructor(private readonly inner: TbSchema<Output, Input>) { super(); }
  toTypeBox(): TSchema { return Type.Optional(this.inner.toTypeBox()); }
  _parse(value: unknown, path: Array<string | number>): SafeParseResult<Output | undefined> {
    if (value === undefined) return { success: true, data: undefined };
    return this.inner._parse(value, path);
  }
}

class TbNullable<Output, Input> extends TbSchema<Output | null, Input | null> {
  constructor(private readonly inner: TbSchema<Output, Input>) { super(); }
  toTypeBox(): TSchema { return Type.Union([this.inner.toTypeBox(), Type.Null()]); }
  _parse(value: unknown, path: Array<string | number>): SafeParseResult<Output | null> {
    if (value === null) return { success: true, data: null };
    return this.inner._parse(value, path);
  }
}

class TbDefault<Output, Input> extends TbSchema<Output, Input | undefined> {
  declare readonly _optionalIn: true;
  override readonly isOptional = true;
  override readonly hasDefault = true;
  constructor(private readonly inner: TbSchema<Output, Input>, private readonly defaultValue: Output) { super(); }
  toTypeBox(): TSchema {
    return { ...this.inner.toTypeBox(), default: this.defaultValue };
  }
  _parse(value: unknown, path: Array<string | number>): SafeParseResult<Output> {
    if (value === undefined) return { success: true, data: structuredClone(this.defaultValue) };
    return this.inner._parse(value, path);
  }
}

class TbRefined<Output, Input, ExtraShape = unknown> extends TbSchema<Output, Input> {
  readonly shape: ExtraShape;
  constructor(private readonly inner: TbSchema<Output, Input>, private readonly check: RefineCheck<Output>) {
    super();
    this.shape = (inner as unknown as { shape: ExtraShape }).shape;
  }
  toTypeBox(): TSchema { return this.inner.toTypeBox(); }
  _parse(value: unknown, path: Array<string | number>): SafeParseResult<Output> {
    const res = this.inner._parse(value, path);
    if (!res.success) return { success: false, error: res.error };
    if (!this.check.fn(res.data)) return fail(path, this.check.message);
    return res;
  }
}

interface StringConstraints {
  trim?: boolean;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  regexes?: RegExp[];
  format?: 'uuid' | 'uri' | 'slide-iso-datetime-ms';
}

class TbString extends TbSchema<string> {
  private readonly c: StringConstraints;
  private readonly schema: TSchema;

  constructor(constraints: StringConstraints = {}) {
    super();
    this.c = constraints;
    this.schema = Type.String({
      ...(constraints.minLength !== undefined ? { minLength: constraints.minLength } : {}),
      ...(constraints.maxLength !== undefined ? { maxLength: constraints.maxLength } : {}),
      ...(constraints.pattern !== undefined ? { pattern: constraints.pattern } : {}),
      ...(constraints.format !== undefined ? { format: constraints.format } : {}),
    });
  }

  private clone(patch: Partial<StringConstraints>): TbString {
    return new TbString({ ...this.c, ...patch });
  }

  trim(): TbString { return this.clone({ trim: true }); }
  min(n: number): TbString {
    return this.clone({ minLength: this.c.minLength !== undefined ? Math.max(this.c.minLength, n) : n });
  }
  max(n: number): TbString {
    return this.clone({ maxLength: this.c.maxLength !== undefined ? Math.min(this.c.maxLength, n) : n });
  }
  length(n: number): TbString {
    return this.clone({
      minLength: this.c.minLength !== undefined ? Math.max(this.c.minLength, n) : n,
      maxLength: this.c.maxLength !== undefined ? Math.min(this.c.maxLength, n) : n,
    });
  }
  regex(re: RegExp): TbString {
    const next = [...(this.c.regexes ?? []), re];
    return this.clone({
      pattern: this.c.pattern === undefined && !re.flags ? re.source : this.c.pattern,
      regexes: next,
    });
  }
  uuid(): TbString { return this.clone({ format: 'uuid' }); }
  url(): TbString { return this.clone({ format: 'uri' }); }

  toTypeBox(): TSchema { return this.schema; }

  _parse(value: unknown, path: Array<string | number>): SafeParseResult<string> {
    if (typeof value !== 'string') return fail(path, 'Expected string');
    const normalized = this.c.trim ? value.trim() : value;
    if (!Value.Check(this.schema, normalized)) {
      const first = [...Value.Errors(this.schema, normalized)][0];
      return fail(path, first?.message ?? 'Invalid string');
    }
    if (this.c.regexes) {
      for (const re of this.c.regexes) {
        if (!re.test(normalized)) return fail(path, `String does not match pattern ${re.source}`);
      }
    }
    return { success: true, data: normalized };
  }
}

interface NumberConstraints {
  coerce?: boolean;
  int?: boolean;
  min?: number;
  max?: number;
  exclusiveMin?: number;
  safe?: boolean;
}

class TbNumber extends TbSchema<number> {
  private readonly c: NumberConstraints;
  private readonly schema: TSchema;

  constructor(constraints: NumberConstraints = {}) {
    super();
    this.c = constraints;
    const opts = {
      ...(constraints.min !== undefined ? { minimum: constraints.min } : {}),
      ...(constraints.max !== undefined ? { maximum: constraints.max } : {}),
      ...(constraints.exclusiveMin !== undefined ? { exclusiveMinimum: constraints.exclusiveMin } : {}),
    };
    this.schema = constraints.int ? Type.Integer(opts) : Type.Number(opts);
  }

  private clone(patch: Partial<NumberConstraints>): TbNumber {
    return new TbNumber({ ...this.c, ...patch });
  }

  int(): TbNumber { return this.clone({ int: true }); }
  min(n: number): TbNumber {
    return this.clone({ min: this.c.min !== undefined ? Math.max(this.c.min, n) : n });
  }
  max(n: number): TbNumber {
    return this.clone({ max: this.c.max !== undefined ? Math.min(this.c.max, n) : n });
  }
  positive(): TbNumber { return this.clone(this.c.int ? { min: Math.max(1, this.c.min ?? 1) } : { exclusiveMin: 0 }); }
  nonnegative(): TbNumber { return this.clone({ min: Math.max(0, this.c.min ?? 0) }); }
  safe(): TbNumber { return this.clone({ safe: true, min: Math.max(Number.MIN_SAFE_INTEGER, this.c.min ?? Number.MIN_SAFE_INTEGER), max: Math.min(Number.MAX_SAFE_INTEGER, this.c.max ?? Number.MAX_SAFE_INTEGER) }); }
  finite(): TbNumber { return this; }

  toTypeBox(): TSchema { return this.schema; }

  _parse(value: unknown, path: Array<string | number>): SafeParseResult<number> {
    let num: number;
    if (this.c.coerce) {
      if (typeof value === 'number') num = value;
      else if (typeof value === 'string') num = value.trim() === '' ? Number.NaN : Number(value);
      else return fail(path, 'Expected numeric value');
    } else {
      if (typeof value !== 'number') return fail(path, 'Expected number');
      num = value;
    }
    if (!Number.isFinite(num)) return fail(path, 'Expected finite number');
    if (this.c.int && !Number.isInteger(num)) return fail(path, 'Expected integer');
    if (this.c.safe && !Number.isSafeInteger(num)) return fail(path, 'Expected safe integer');
    if (!Value.Check(this.schema, num)) {
      const first = [...Value.Errors(this.schema, num)][0];
      return fail(path, first?.message ?? 'Invalid number');
    }
    return { success: true, data: num };
  }
}

class TbBoolean extends TbSchema<boolean> {
  private readonly schema = Type.Boolean();
  toTypeBox(): TSchema { return this.schema; }
  _parse(value: unknown, path: Array<string | number>): SafeParseResult<boolean> {
    if (!Value.Check(this.schema, value)) return fail(path, 'Expected boolean');
    return { success: true, data: value };
  }
}

class TbUnknown extends TbSchema<unknown> {
  private readonly schema = Type.Unknown();
  toTypeBox(): TSchema { return this.schema; }
  _parse(value: unknown): SafeParseResult<unknown> { return { success: true, data: value }; }
}

class TbLiteral<T extends string | number | boolean> extends TbSchema<T> {
  private readonly schema: TSchema;
  constructor(private readonly literalValue: T) {
    super();
    this.schema = Type.Literal(literalValue);
  }
  toTypeBox(): TSchema { return this.schema; }
  _parse(value: unknown, path: Array<string | number>): SafeParseResult<T> {
    if (value !== this.literalValue) return fail(path, `Expected literal ${JSON.stringify(this.literalValue)}`);
    return { success: true, data: value as T };
  }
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
  _parse(value: unknown, path: Array<string | number>): SafeParseResult<T[number]> {
    if (typeof value !== 'string' || !this.allowed.has(value)) {
      return fail(path, `Expected one of ${this.values.join(', ')}`);
    }
    return { success: true, data: value as T[number] };
  }
}

class TbArray<ItemOut, ItemIn> extends TbSchema<ItemOut[], ItemIn[]> {
  private readonly minItems?: number;
  private readonly maxItems?: number;
  private readonly schema: TSchema;

  constructor(private readonly item: TbSchema<ItemOut, ItemIn>, bounds: { minItems?: number; maxItems?: number } = {}) {
    super();
    this.minItems = bounds.minItems;
    this.maxItems = bounds.maxItems;
    this.schema = Type.Array(item.toTypeBox(), {
      ...(bounds.minItems !== undefined ? { minItems: bounds.minItems } : {}),
      ...(bounds.maxItems !== undefined ? { maxItems: bounds.maxItems } : {}),
    });
  }

  min(n: number): TbArray<ItemOut, ItemIn> { return new TbArray(this.item, { minItems: n, maxItems: this.maxItems }); }
  max(n: number): TbArray<ItemOut, ItemIn> { return new TbArray(this.item, { minItems: this.minItems, maxItems: n }); }
  toTypeBox(): TSchema { return this.schema; }

  _parse(value: unknown, path: Array<string | number>): SafeParseResult<ItemOut[]> {
    if (!Array.isArray(value)) return fail(path, 'Expected array');
    if (this.minItems !== undefined && value.length < this.minItems) return fail(path, `Expected at least ${this.minItems} items`);
    if (this.maxItems !== undefined && value.length > this.maxItems) return fail(path, `Expected at most ${this.maxItems} items`);
    const out: ItemOut[] = [];
    for (let i = 0; i < value.length; i++) {
      const parsed = this.item._parse(value[i], [...path, i]);
      if (!parsed.success) return { success: false, error: parsed.error };
      out.push(parsed.data);
    }
    return { success: true, data: out };
  }
}

class TbRecord<K extends string, VOut, VIn> extends TbSchema<Record<K, VOut>, Record<K, VIn>> {
  private readonly schema: TSchema;
  constructor(private readonly keySchema: TbSchema<K>, private readonly valSchema: TbSchema<VOut, VIn>) {
    super();
    this.schema = Type.Record(keySchema.toTypeBox(), valSchema.toTypeBox());
  }
  toTypeBox(): TSchema { return this.schema; }
  _parse(value: unknown, path: Array<string | number>): SafeParseResult<Record<K, VOut>> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(path, 'Expected record object');
    const out: Record<string, VOut> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
        return fail([...path, k], `Forbidden key: ${k}`);
      }
      const pk = this.keySchema._parse(k, [...path, k]);
      if (!pk.success) return { success: false, error: pk.error };
      if (pk.data === '__proto__' || pk.data === 'constructor' || pk.data === 'prototype') {
        return fail([...path, pk.data], `Forbidden key: ${pk.data}`);
      }
      const pv = this.valSchema._parse(v, [...path, k]);
      if (!pv.success) return { success: false, error: pv.error };
      Object.defineProperty(out, pk.data, { value: pv.data, enumerable: true, writable: true, configurable: true });
    }
    return { success: true, data: out as Record<K, VOut> };
  }
}

type Shape = Record<string, TbSchema<any, any>>;

type OptionalKeys<S extends Shape> = {
  [K in keyof S]: S[K] extends { readonly _optionalOut: true } ? K : never;
}[keyof S];
type RequiredKeys<S extends Shape> = Exclude<keyof S, OptionalKeys<S>>;
type ObjectOutput<S extends Shape> = {
  [K in RequiredKeys<S>]: S[K]['_output'];
} & {
  [K in OptionalKeys<S>]?: S[K]['_output'];
};

type OptionalInputKeys<S extends Shape> = {
  [K in keyof S]: S[K] extends { readonly _optionalIn: true } ? K : never;
}[keyof S];
type RequiredInputKeys<S extends Shape> = Exclude<keyof S, OptionalInputKeys<S>>;
type ObjectInput<S extends Shape> = {
  [K in RequiredInputKeys<S>]: S[K]['_input'];
} & {
  [K in OptionalInputKeys<S>]?: S[K]['_input'];
};

type Prettify<T> = { [K in keyof T]: T[K] } & {};

class TbObject<S extends Shape> extends TbSchema<Prettify<ObjectOutput<S>>, Prettify<ObjectInput<S>>> {
  private readonly schema: TSchema;
  constructor(readonly shape: S, private readonly isStrict: boolean) {
    super();
    const props: Record<string, TSchema> = {};
    for (const [k, field] of Object.entries(shape)) {
      props[k] = field.isOptional ? Type.Optional(field.toTypeBox()) : field.toTypeBox();
    }
    this.schema = Type.Object(props, isStrict ? { additionalProperties: false } : {});
  }

  override refine(fn: (value: Prettify<ObjectOutput<S>>) => boolean, opts?: { message?: string } | string): TbRefined<Prettify<ObjectOutput<S>>, Prettify<ObjectInput<S>>, S> {
    const message = typeof opts === 'string' ? opts : (opts?.message ?? 'Invalid value');
    return new TbRefined<Prettify<ObjectOutput<S>>, Prettify<ObjectInput<S>>, S>(this, { fn, message });
  }

  strict(): TbObject<S> {
    return new TbObject(this.shape, true);
  }

  extend<E extends Shape>(extra: E): TbObject<Omit<S, keyof E> & E> {
    return new TbObject({ ...this.shape, ...extra } as Omit<S, keyof E> & E, this.isStrict);
  }

  omit<M extends Partial<Record<keyof S, true>>>(mask: M): TbObject<Omit<S, keyof M>> {
    const next: Record<string, TbSchema<any, any>> = {};
    for (const [k, v] of Object.entries(this.shape)) {
      if (!(Object.prototype.hasOwnProperty.call(mask, k) && Boolean((mask as Record<string, unknown>)[k]))) {
        next[k] = v;
      }
    }
    return new TbObject(next as Omit<S, keyof M>, this.isStrict);
  }

  toTypeBox(): TSchema { return this.schema; }

  _parse(value: unknown, path: Array<string | number>): SafeParseResult<Prettify<ObjectOutput<S>>> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(path, 'Expected object');
    const raw = value as Record<string, unknown>;
    const known = new Set(Object.keys(this.shape));
    if (this.isStrict) {
      for (const k of Object.keys(raw)) {
        if (!known.has(k)) return fail([...path, k], `Unrecognized key: ${k}`);
      }
    }
    const out: Record<string, unknown> = {};
    for (const [k, field] of Object.entries(this.shape)) {
      const hasProp = Object.prototype.hasOwnProperty.call(raw, k);
      const val = hasProp ? raw[k] : undefined;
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
  if (Array.isArray(record.anyOf) && record.anyOf.length > 0
    && record.anyOf.every(branch => branch && typeof branch === 'object' && (branch as any).type === 'string' && typeof (branch as any).const === 'string')) {
    const { anyOf, ...rest } = record;
    return { ...stripTypeBoxSymbols(rest) as Record<string, unknown>, type: 'string', enum: anyOf.map(b => (b as any).const) };
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (k === 'format' && v === 'slide-iso-datetime-ms') {
      out.format = 'date-time';
      continue;
    }
    out[k] = stripTypeBoxSymbols(v);
  }
  return out;
}

export function toJSONSchema(schema: TbSchema<any, any>): Record<string, unknown> {
  return stripTypeBoxSymbols(schema.toTypeBox()) as Record<string, unknown>;
}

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
  iso: {
    datetime: (_opts?: { precision?: 3 }) => new TbString({ format: 'slide-iso-datetime-ms' }),
  },
  coerce: {
    number: () => new TbNumber({ coerce: true }),
  },
  toJSONSchema,
};
