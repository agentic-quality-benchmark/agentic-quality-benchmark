/**
 * Adapter Layer — Barrel Export
 *
 * Re-exports adapter registry, normalizer, and base adapter.
 * Import from '@aqb/harness' or directly from this module.
 */

export { AdapterRegistry, registry } from './registry.js';
export { BaseAdapter } from './base-adapter.js';
export {
  normalizeSarif,
  normalizeEslintOutput,
  normalizeGenericJson,
} from './normalizer.js';
export type {
  RawToolOutput,
  OutputFormat,
  FieldMappings,
} from './normalizer.js';

// Re-export adapter interface types for convenience
export type { AQBToolAdapter, AdapterSample, CorpusSample, Finding } from '../types.js';
