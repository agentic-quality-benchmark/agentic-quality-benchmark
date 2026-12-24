/**
 * Test-only: undo label redaction.
 *
 * The harness hands adapters a label-free AdapterSample. Oracle-style mock
 * adapters in the tests need the ground truth to build "perfect" findings,
 * so tests/setup.ts records every redaction and `reveal` looks the original
 * sample up. A value that was never redacted is returned unchanged.
 */
import type { AdapterSample, CorpusSample } from '../../src/types.js';

type Store = Map<string, CorpusSample>;
const KEY = '__aqbRevealStore__';

export function revealStore(): Store {
  const g = globalThis as Record<string, unknown>;
  if (!g[KEY]) g[KEY] = new Map<string, CorpusSample>();
  return g[KEY] as Store;
}

export function reveal(sample: AdapterSample | CorpusSample): CorpusSample {
  return revealStore().get(sample.id) ?? (sample as CorpusSample);
}
