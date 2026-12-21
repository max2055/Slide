import { redactSensitiveText } from './log-redaction.js';
import { isForbiddenCredentialFieldName } from '../tools/credential-guard.js';

const SENSITIVE_KEY = /(?:password|passwd|pwd|secret|token|api[_-]?key|authorization|cookie|credential|connection[_-]?string|private[_-]?key)/i;

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key) || isForbiddenCredentialFieldName(key, { allowCredentialRef: false });
}

export function redactSensitiveData(value: unknown): unknown {
  if (typeof value === 'string') return redactSensitiveText(value);
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (Array.isArray(value)) return value.map(redactSensitiveData);
  if (!value || typeof value !== 'object') return value;

  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
    key,
    isSensitiveKey(key) ? '[REDACTED]' : redactSensitiveData(entry),
  ]));
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
