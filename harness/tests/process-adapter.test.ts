/**
 * An adapter run in a child process: its faults stay in the child.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startProcessAdapter } from '../src/adapters/process-adapter.js';
import { resolveAdapter } from '../src/adapters/builtin.js';
import { AdapterRegistry, registry } from '../src/adapters/registry.js';
import { describeConditions, compareConditions } from '../src/conditions.js';
import { runEvaluation } from '../src/runner.js';
import { isTransient } from '../src/retry.js';
import { parseCliArgs, runCommand } from '../src/cli.js';
import type { AdapterSample, AQBToolAdapter, CorpusSample } from '../src/types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAULTY = path.join(here, 'fixtures', 'faulty-adapter.mjs');
const CORPUS = path.resolve(here, '..', '..', 'corpus', 'v0.1');

const sample = (content: string): AdapterSample => ({
  id: 's', domain: 'defects', language: 'python', files: [{ path: 'a.py', content }],
});
const pidOf = async (adapter: AQBToolAdapter, content = 'ok') =>
  Number((await adapter.analyze(sample(content)))[0].description.slice(4));

const started: AQBToolAdapter[] = [];
const start = async (options = {}) => {
  const adapter = await startProcessAdapter(FAULTY, options);
  started.push(adapter);
  return adapter as AQBToolAdapter & { restarts: () => number };
};
afterEach(async () => {
  for (const adapter of started.splice(0)) await adapter.teardown?.();
  registry.clear();
});

describe('process adapter', () => {
  it('reports the name, version, resources and optional methods of the adapter it loaded', async () => {
    const adapter = await start();
    expect(adapter.name).toBe('faulty');
    expect(adapter.version).toBe('1.2.3');
    expect(adapter.declareResources?.()).toEqual({ tools: [], network: false });
    expect(typeof adapter.verifyClaim).toBe('function');
    expect(typeof adapter.resetMemory).toBe('function');
    expect(adapter.isolation).toBe('child-process');
  });

  it('picks up a version and resources the adapter only knows after setup()', async () => {
    const adapter = await start();
    await adapter.setup!();
    expect(adapter.version).toBe('1.2.4');
    expect(adapter.declareResources?.()).toEqual({ tools: ['found-in-setup'], network: false });
  });

  it('runs analyze() in another process and returns its findings', async () => {
    const adapter = await start();
    const pid = await pidOf(adapter);
    expect(pid).toBeGreaterThan(0);
    expect(pid).not.toBe(process.pid);
  });

  it('forwards verifyClaim()', async () => {
    const adapter = await start();
    expect(await adapter.verifyClaim!({ claim: 'c', language: 'python', files: [] } as never)).toEqual({ verdict: 'cannot-verify' });
  });

  it('fails to start for a module that is not an adapter', async () => {
    await expect(startProcessAdapter(path.join(here, 'fixtures', 'no-such-adapter.mjs'))).rejects.toThrow(/Could not load adapter module/);
  });

  it('survives an adapter that calls process.exit(): that call fails, the next one works', async () => {
    const adapter = await start();
    const before = await pidOf(adapter);
    await expect(adapter.analyze(sample('EXIT'))).rejects.toThrow('adapter process ended (exit code 7)');
    const after = await pidOf(adapter);
    expect(after).not.toBe(before);
    expect(adapter.restarts()).toBe(1);
  });

  it('survives an error thrown outside any promise', async () => {
    const adapter = await start();
    await expect(adapter.analyze(sample('UNCAUGHT'))).rejects.toThrow(/adapter process ended/);
    expect(await pidOf(adapter)).toBeGreaterThan(0);
  });

  it('kills a call that never yields once it is over its time limit', async () => {
    const adapter = await start({ callTimeoutMs: 400 });
    const before = await pidOf(adapter);
    const t0 = Date.now();
    await expect(adapter.analyze(sample('HANG'))).rejects.toThrow('Timed out after 400ms (adapter process killed)');
    expect(Date.now() - t0).toBeLessThan(3000);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(() => process.kill(before, 0)).toThrow(); // the hung process is gone
    expect(await pidOf(adapter)).not.toBe(before);
  });

  it('passes on whether the adapter called its error transient', async () => {
    const adapter = await start();
    const error = await adapter.analyze(sample('TRANSIENT')).catch((e: unknown) => e);
    expect((error as Error).message).toBe('try me again');
    expect(isTransient(error)).toBe(true);
  });

  it('serves calls made at the same time from different processes', async () => {
    const adapter = await start();
    const [a, b] = await Promise.all([pidOf(adapter, 'SLOW 1'), pidOf(adapter, 'SLOW 2')]);
    expect(a).not.toBe(b);
  });

  it('adds up usage over its processes, those that have ended included', async () => {
    const adapter = await start();
    await Promise.all([pidOf(adapter, 'SLOW 1'), pidOf(adapter, 'SLOW 2')]);
    await pidOf(adapter);
    expect(adapter.getUsage?.()).toEqual({ total_tokens: 30, cost_usd: 0.03, served_models: ['model-x'] });
    await expect(adapter.analyze(sample('EXIT'))).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await pidOf(adapter);
    expect(adapter.getUsage?.().total_tokens).toBe(40);
  });

  it('resets the memory of every process', async () => {
    const adapter = await start();
    await pidOf(adapter);
    await adapter.resetMemory!();
    await pidOf(adapter);
    expect(adapter.getUsage?.().total_tokens).toBe(10);
  });

  it('is recorded in the run conditions, and differs from an in-process run', async () => {
    const adapter = await start();
    const isolated = describeConditions({ adapter, selected: [], timeout_ms: 1, concurrency: 1 });
    const inProcess = describeConditions({ adapter: { declareResources: adapter.declareResources }, selected: [], timeout_ms: 1, concurrency: 1 });
    expect(isolated.isolation).toBe('child-process');
    expect(inProcess.isolation).toBe('in-process');
    expect(compareConditions(isolated, inProcess).differences.join(' ')).toContain('isolation');
  });
});

describe('a run with an adapter that crashes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqb-proc-'));
  const write = (id: string, content: string) => {
    const s: CorpusSample = {
      id, domain: 'defects', category: 'logic-error', language: 'python', difficulty: 1,
      files: [{ path: 'a.py', content }],
      ground_truth: {
        issues: [{ type: 'logic-error', severity: 'low', location: { file: 'a.py', line_start: 1, line_end: 1 }, description: 'd', fix_available: false }],
        false_positives: [],
      },
      metadata: { source: 'synthetic', sourcing_method: 'synthetic_injection', human_verified: false, verification_date: '2026-12-26', verified_by: ['test'], license: 'MIT' },
    } as CorpusSample;
    fs.mkdirSync(path.join(dir, 'defects', 'logic-error'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'defects', 'logic-error', `${id}.json`), JSON.stringify(s));
  };
  write('defects-logic-error-001', 'x = 1\n');
  write('defects-logic-error-002', 'EXIT\n');
  write('defects-logic-error-003', 'HANG\n');
  write('defects-logic-error-004', 'y = 2\n');

  it('finishes: the crashed and the hung sample are errors, the others are scored, however slow a restart is', async () => {
    const reg = new AdapterRegistry();
    // The host takes longer to start than a sample is allowed to take. Starting a new child
    // after the crash and after the kill must not use up the next sample's time.
    const name = await resolveAdapter(FAULTY, reg, { callTimeoutMs: 500, hostPath: path.join(here, 'fixtures', 'slow-host.ts') });
    registry.register(reg.get(name)!);
    const result = await runEvaluation({ adapter: name, corpusDir: dir, concurrency: 1, timeout: 500, retries: 0 });
    expect(result.samples_processed).toBe(2);
    expect(result.samples_failed).toBe(2);
    expect(result.errors.map((e) => e.sample_id).sort()).toEqual(['defects-logic-error-002', 'defects-logic-error-003']);
    expect(result.raw.true_positives).toHaveLength(2);
    expect(result.scorecard.conditions?.isolation).toBe('child-process');
  });
});

describe('aqb run', () => {
  it('parses --in-process', () => {
    expect(parseCliArgs(['run', '--in-process']).inProcess).toBe(true);
    expect(parseCliArgs(['run']).inProcess).toBe(false);
  });

  it('gives the same scores in a child process as in the harness process', async () => {
    const base = ['run', '--adapter', 'blind', '--corpus', CORPUS, '--domain', 'contracts', '--format', 'json'];
    const isolated = JSON.parse(await runCommand(parseCliArgs(base)));
    registry.clear();
    const inProcess = JSON.parse(await runCommand(parseCliArgs([...base, '--in-process'])));
    expect(isolated.conditions.isolation).toBe('child-process');
    expect(inProcess.conditions.isolation).toBe('in-process');
    const untimed = ({ mean_time_to_detect_ms: _m, total_latency_ms: _t, ...rest }: Record<string, unknown>) => rest;
    expect(untimed(isolated.metrics)).toEqual(untimed(inProcess.metrics));
    expect(isolated.findings.length).toBe(inProcess.findings.length);
    // a run with no failed sample says so with an empty list, not a missing field
    expect(isolated.errors).toEqual([]);
  });

  it('writes failed samples without the absolute paths in their messages', async () => {
    registry.clear();
    registry.register({
      name: 'lost', version: '1',
      analyze: async () => { throw new Error(`ENOENT: ${os.homedir()}/.local/bin/tool in ${os.tmpdir()}/aqb-work-1`); },
    });
    const out = await runCommand(parseCliArgs(['run', '--adapter', 'lost', '--corpus', CORPUS, '--domain', 'contracts', '--limit', '2', '--format', 'json', '--in-process', '--retries', '0']));
    const errors = JSON.parse(out).errors as Array<{ sample_id: string; error: string }>;
    expect(errors).toHaveLength(2);
    for (const e of errors) expect(e.error).toBe('ENOENT: <path>/tool in <path>/aqb-work-1');
    expect(out).not.toContain(os.homedir());
  });
});
