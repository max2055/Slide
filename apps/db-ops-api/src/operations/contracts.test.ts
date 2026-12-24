import { describe, expect, it } from 'vitest';
import { operationsContentHash, OperationsError, assertExpectedVersion, caseStateSchema } from './contracts.js';

describe('operations internal contracts', () => {
  it('hashes substantive fields canonically and rejects non-JSON values', () => {
    const base = { a: 1, b: ['x', 'y'], c: { z: true, m: 'ok' } };
    const hash = operationsContentHash(base);
    expect(operationsContentHash({ c: { m: 'ok', z: true }, b: ['x', 'y'], a: 1 })).toBe(hash);
    expect(operationsContentHash({ ...base, b: ['y', 'x'] })).not.toBe(hash);
    expect(() => operationsContentHash({ missing: undefined })).toThrow();
    expect(() => operationsContentHash({ number: NaN })).toThrow();
  });

  it('preserves conflict, expired and unknown error semantics', () => {
    expect(() => assertExpectedVersion(1, 2)).toThrow('OPERATIONS_VERSION_CONFLICT');
    expect(() => assertExpectedVersion(0, 0)).toThrow('OPERATIONS_INPUT_INVALID');
    expect(assertExpectedVersion(2, 2)).toBeUndefined();
    expect(new OperationsError('OPERATIONS_NOT_FOUND').statusCode).toBe(404);
    expect(new OperationsError('OPERATIONS_FORBIDDEN').statusCode).toBe(403);
    expect(new OperationsError('OPERATIONS_EXPIRED').statusCode).toBe(410);
    expect(new OperationsError('OPERATIONS_PRECONDITION_FAILED').statusCode).toBe(422);
    expect(new OperationsError('OPERATIONS_DEPENDENCY_UNAVAILABLE').statusCode).toBe(503);
    expect(caseStateSchema.parse('published')).toBe('published');
    expect(caseStateSchema.safeParse('invalid').success).toBe(false);
  });
});
