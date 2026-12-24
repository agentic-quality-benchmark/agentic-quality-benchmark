import { vi } from 'vitest';
import { revealStore } from './helpers/reveal.js';

// Record each redaction so oracle mocks can call reveal(). The redacted value
// itself is untouched; tests/redact.test.ts checks the real function.
vi.mock('../src/redact.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/redact.js')>();
  return {
    ...real,
    toAdapterSample: (sample: Parameters<typeof real.toAdapterSample>[0]) => {
      const redacted = real.toAdapterSample(sample);
      revealStore().set(redacted.id, sample);
      return redacted;
    },
  };
});
