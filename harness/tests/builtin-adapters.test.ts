import { describe, it, expect, beforeEach } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import { AdapterRegistry } from '../src/adapters/registry.js';
import {
  BUILTIN_ADAPTERS,
  UNAVAILABLE_ADAPTERS,
  resolveAdapter,
  loadAdapterFromPath,
  looksLikePath,
} from '../src/adapters/builtin.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixtures', 'noise-adapter.mjs');
const harnessDir = path.resolve(here, '..');
const corpusDir = path.resolve(here, '..', '..', 'corpus', 'v0.1');

describe('resolveAdapter', () => {
  let reg: AdapterRegistry;
  beforeEach(() => { reg = new AdapterRegistry(); });

  it('registers each built-in by name', async () => {
    for (const name of Object.keys(BUILTIN_ADAPTERS)) {
      // claude-cli registers under the name of its model
      const registered = name === 'claude-cli' ? 'claude-cli-haiku' : name;
      expect(await resolveAdapter(name, reg)).toBe(registered);
      expect(reg.get(registered)?.name).toBe(registered);
    }
  });

  it('refuses stub adapters and says why', async () => {
    for (const name of Object.keys(UNAVAILABLE_ADAPTERS)) {
      await expect(resolveAdapter(name, reg)).rejects.toThrow(/not available/);
      expect(reg.has(name)).toBe(false);
    }
  });

  it('lists built-ins when the name is unknown', async () => {
    await expect(resolveAdapter('nope', reg)).rejects.toThrow(/eslint.*semgrep/s);
  });

  it('loads an adapter class from a module path', async () => {
    expect(looksLikePath(fixture)).toBe(true);
    const name = await resolveAdapter(fixture, reg);
    expect(name).toBe('fixture-noise');
    expect(typeof reg.get(name)?.analyze).toBe('function');
  });

  it('rejects a module with no adapter export', async () => {
    await expect(loadAdapterFromPath(path.join(here, 'fixtures', 'missing.mjs'))).rejects.toThrow(/Could not load/);
    await expect(loadAdapterFromPath(fileURLToPath(import.meta.url).replace('builtin-adapters.test.ts', '../src/statistics.ts'))).rejects.toThrow(/no export/);
  });
});

describe('aqb run, spawned', () => {
  const run = (args: string[]) => {
    try {
      const stdout = execFileSync(path.join(harnessDir, 'node_modules', '.bin', 'tsx'), ['src/cli.ts', ...args], {
        cwd: harnessDir, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { code: 0, stdout, stderr: '' };
    } catch (err) {
      const e = err as { status: number; stdout: string; stderr: string };
      return { code: e.status, stdout: e.stdout, stderr: e.stderr };
    }
  };

  it('runs a built-in adapter over the real corpus and prints a scorecard', () => {
    const r = run(['run', '-a', 'axe', '-c', corpusDir, '--domain', 'accessibility', '-f', 'json']);
    expect(r.code).toBe(0);
    const result = JSON.parse(r.stdout);
    expect(result.tool).toBe('axe');
    expect(typeof result.metrics.recall).toBe('number');
  }, 30_000);

  it('runs an adapter module given by path', () => {
    const r = run(['run', '-a', fixture, '-c', corpusDir, '--limit', '10', '-f', 'json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).tool).toBe('fixture-noise');
  }, 30_000);

  it('exits 3 with the reason for a stub adapter', () => {
    const r = run(['run', '-a', 'llm-raw', '-c', corpusDir]);
    expect(r.code).toBe(3);
    expect(r.stderr).toMatch(/not available/);
  }, 30_000);
});
