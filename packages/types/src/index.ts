/**
 * @codegraph/types
 * Shared type definitions for CodeGraph MVP
 */

// Re-export all types
export * from './nodes';
export * from './edges';
export * from './graph';
export * from './plugin';
export * from './document';
export * from './nlp';
export * from './labels';
export * from './history';
export * from './analysis';

/** Date.parse rolls impossible calendar days into the next month. Check the local date before applying its offset. */
export function knowledgeTime(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && Math.abs(value) <= 8640000000000000) return value;
  if (typeof value === 'string') {
    const match = /^(\d{4}-\d{2}-\d{2})(?:[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?)?$/.exec(value);
    const ms = Date.parse(value);
    if (match && Number.isFinite(ms) && new Date(match[1]!).toISOString().slice(0,10) === match[1]) return ms;
  }
  throw new Error('Invalid date');
}
