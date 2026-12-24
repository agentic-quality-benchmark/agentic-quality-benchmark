import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// This file checks the real redaction, not the recording wrapper from setup.ts.
vi.unmock('../src/redact.js');

import { toAdapterSample, opaqueSampleId, presentedDomain } from '../src/redact.js';
import { runEvaluation } from '../src/runner.js';
import { runPhase1 } from '../src/agentic/phase1.js';
import { runPhase2 } from '../src/agentic/phase2.js';
import { runPhase4 } from '../src/agentic/phase4.js';
import { registry } from '../src/adapters/registry.js';
import { loadCorpusFromDirectory } from '../src/corpus/loader.js';
import type { AQBToolAdapter, CorpusSample } from '../src/types.js';

const corpusDir = path.resolve(__dirname, '..', '..', 'corpus', 'v0.1');
const ALLOWED_KEYS = ['domain', 'files', 'id', 'language'];

function clean(): CorpusSample {
  return {
    id: 'security-adversarial-negatives-001',
    domain: 'fabrication-stress-test',
    category: 'adversarial-negatives',
    language: 'typescript',
    difficulty: 4,
    files: [{ path: 'src/a.ts', content: 'export const a = 1;' }],
    ground_truth: { issues: [], false_positives: [{ location: { file: 'src/a.ts', line_start: 1, line_end: 1 }, reason: 'fine' }] },
    metadata: { source: 'synthetic', sourcing_method: 'adversarial_negative', human_verified: true, verification_date: '2026-01-01', verified_by: ['a', 'b'] },
  };
}

/** Adapter that records exactly what the harness handed it. */
function recorder(name: string) {
  const seen: unknown[] = [];
  const adapter: AQBToolAdapter = {
    name, version: '1.0.0',
    analyze: async (sample) => { seen.push(sample); return []; },
  };
  return { adapter, seen };
}

function expectLabelFree(seen: unknown[]) {
  expect(seen.length).toBeGreaterThan(0);
  for (const s of seen) {
    expect(Object.keys(s as object).sort()).toEqual(ALLOWED_KEYS);
    const text = JSON.stringify(s);
    expect(text).not.toMatch(/ground_truth|sourcing_method|adversarial|fabrication|difficulty|"category"/);
  }
}

describe('toAdapterSample', () => {
  it('keeps only id, domain, language and files', () => {
    expect(Object.keys(toAdapterSample(clean())).sort()).toEqual(ALLOWED_KEYS);
  });

  it('replaces the id, which embeds the category, with a stable opaque one', () => {
    const a = toAdapterSample(clean());
    expect(a.id).toMatch(/^sample-[0-9a-f]{12}$/);
    expect(a.id).toBe(opaqueSampleId('security-adversarial-negatives-001'));
    expect(a.id).not.toContain('adversarial');
  });

  it('does not present the clean-code domain', () => {
    expect(presentedDomain('fabrication-stress-test')).toBe('defects');
    expect(presentedDomain('security')).toBe('security');
    expect(toAdapterSample(clean()).domain).toBe('defects');
  });

  it('copies files so an adapter cannot edit the corpus sample', () => {
    const original = clean();
    const a = toAdapterSample(original);
    a.files[0].content = 'changed';
    expect(original.files[0].content).toBe('export const a = 1;');
  });

  it('gives distinct ids to every sample in the real corpus', () => {
    const samples = loadCorpusFromDirectory(corpusDir);
    expect(new Set(samples.map((s) => opaqueSampleId(s.id))).size).toBe(samples.length);
  });
});

describe('every path that calls an adapter redacts first', () => {
  let tmp: string;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aqb-redact-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); registry.clear(); });

  it('runEvaluation over the real corpus', async () => {
    const { adapter, seen } = recorder('redact-runner');
    registry.register(adapter);
    const r = await runEvaluation({ adapter: adapter.name, corpusDir, concurrency: 4, timeout: 5000 });
    expect(seen.length).toBe(r.samples_processed);
    expectLabelFree(seen);
  });

  it('phase 1, phase 2 and phase 4', async () => {
    const samples = loadCorpusFromDirectory(corpusDir);
    const fabrication = samples.filter((s) => s.domain === 'fabrication-stress-test');
    for (const run of [
      (a: AQBToolAdapter) => runPhase1({ adapter: a, samples: samples.slice(0, 20) } as never),
      (a: AQBToolAdapter) => runPhase2({ adapter: a, samples: samples.slice(0, 30) } as never),
      (a: AQBToolAdapter) => runPhase4({ adapter: a, samples, fabricationSamples: fabrication } as never),
    ]) {
      const { adapter, seen } = recorder('redact-phase');
      await run(adapter);
      expectLabelFree(seen);
    }
  });
});
