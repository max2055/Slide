/** Shared resource identity & policy error primitives backed by TypeBox. */
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

export type ResourceKind = 'instance' | 'server' | 'network_device';
export interface Ref { type: ResourceKind; id: number; }

const RefTypeBox = Type.Object({
  type: Type.Union([Type.Literal('instance'), Type.Literal('server'), Type.Literal('network_device')]),
  id: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
}, { additionalProperties: false });

const OPERATION_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const parser = <T>(check: (input: unknown) => input is T, code: string) => ({
  safeParse(input: unknown): { success: true; data: T } | { success: false; error: Error } {
    return check(input) ? { success: true, data: input } : { success: false, error: new PolicyError(code, 400) };
  },
  parse(input: unknown): T {
    const res = this.safeParse(input);
    if (!res.success) throw res.error;
    return res.data;
  },
});

export const RefSchema = parser<Ref>((input): input is Ref => Value.Check(RefTypeBox, input), 'POLICY_RESOURCE');
export const OperationKeySchema = parser<string>(
  (input): input is string => typeof input === 'string' && OPERATION_KEY_RE.test(input),
  'OPERATION_KEY_INVALID',
);

export type ResourceRefType = Static<typeof RefTypeBox>;
export const refKey = (ref: Ref): string => `${ref.type}:${ref.id}`;

export function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export class PolicyError extends Error {
  constructor(public readonly code: string, public readonly status = 400) { super(code); }
}

export function rule(value: unknown, code: string, status = 400): asserts value {
  if (!value) throw new PolicyError(code, status);
}
