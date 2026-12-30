/**
 * The AQE adapter: `aqe security --sast` per sample.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { AQEAdapter, findingsFromScan } from '../src/adapters/aqe-adapter.js';
import type { Exec } from '../src/adapters/aqe-adapter.js';
import { resolveAdapter, BUILTIN_ADAPTERS } from '../src/adapters/builtin.js';
import { AdapterRegistry } from '../src/adapters/registry.js';
import { isTransient } from '../src/retry.js';
import type { AdapterSample } from '../src/types.js';

const sample = (over: Partial<AdapterSample> = {}): AdapterSample => ({
  id: 'opaque', domain: 'security', language: 'typescript',
  files: [{ path: 'src/db/users.ts', content: 'const q = "SELECT " + id;\ndb.query(q);\n' }],
  ...over,
});

/** A stand-in for the CLI: records what it was asked and answers with `scan(root)`. */
function fake(scan: (root: string) => unknown, seen: Array<{ args: string[]; cwd: string; files: string[] }> = []): Exec {
  return async (_command, args, cwd) => {
    if (args[0] === '--version') return { stdout: '3.16.1\n', code: 0 };
    const root = args[args.indexOf('--target') + 1];
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) walk(path.join(dir, entry.name));
        else files.push(path.relative(root, path.join(dir, entry.name)));
      }
    };
    walk(root);
    seen.push({ args, cwd, files });
    const body = scan(root);
    return { stdout: typeof body === 'string' ? body : JSON.stringify(body), code: 1 };
  };
}
const analysed = (root: string, vulnerabilities: unknown[]) => ({
  vulnerabilities,
  evidence: {
    files: [{ path: path.join(root, 'src/db/users.ts'), status: 'analyzed' }],
    engines: [{ id: 'patterns', status: 'completed' }, { id: 'semgrep', status: 'unavailable' }],
  },
});

describe('AQEAdapter', () => {
  it('is a built-in adapter', async () => {
    expect(BUILTIN_ADAPTERS.aqe).toBeDefined();
    const reg = new AdapterRegistry();
    expect(await resolveAdapter('aqe', reg)).toBe('aqe');
  });

  it('writes the sample to an empty directory, scans it, and maps what the scan reports', async () => {
    const seen: Array<{ args: string[]; cwd: string; files: string[] }> = [];
    const adapter = new AQEAdapter({
      exec: fake((root) => analysed(root, [
        { severity: 'critical', type: 'SQL Injection', file: path.join(root, 'src/db/users.ts'), line: 2, message: 'Dynamic SQL [CWE-89]' },
        { severity: 'odd', type: 'Debug enabled', file: path.join(root, 'src/db/users.ts'), line: 1, message: 'debug left on' },
      ]), seen),
    });
    await adapter.setup();
    const findings = await adapter.analyze(sample());
    expect(adapter.version).toBe('3.16.1');
    expect(seen[0].args.slice(0, 2)).toEqual(['security', '--sast']);
    expect(seen[0].files).toEqual(['src/db/users.ts']);
    expect(findings).toHaveLength(2);
    expect(findings[0]).toMatchObject({
      domain: 'security', category: 'CWE-89', severity: 'critical',
      location: { file: 'src/db/users.ts', line_start: 2, line_end: 2 },
    });
    expect(findings[1]).toMatchObject({ category: 'Debug enabled', severity: 'medium' });
    expect(fs.existsSync(seen[0].cwd)).toBe(false); // the sample directory is removed
    expect(adapter.declareResources()).toEqual({ tools: ['aqe security --sast', 'engine:patterns'], network: false, call_timeout_ms: 120_000 });
    expect(adapter.getUsage()).toEqual({ total_tokens: 0, cost_usd: 0 });
    await adapter.teardown();
  });

  it('returns no findings when the scan read the file and reported nothing', async () => {
    const adapter = new AQEAdapter({ exec: fake((root) => analysed(root, [])) });
    expect(await adapter.analyze(sample())).toEqual([]);
    await adapter.teardown();
  });

  it('fails the sample when no file was analysed: an unread file is not a clean review', async () => {
    const adapter = new AQEAdapter({
      exec: fake(() => ({ vulnerabilities: [], evidence: { files: [{ status: 'unsupported', reason: 'Unsupported language for built-in SAST patterns' }] } })),
    });
    const error = await adapter.analyze(sample({ language: 'python' })).catch((e: unknown) => e);
    expect((error as Error).message).toContain('did not analyse this sample: Unsupported language');
    expect(isTransient(error)).toBe(false);
    await adapter.teardown();
  });

  it('fails the sample for a domain the scan does not review', async () => {
    const adapter = new AQEAdapter({ exec: fake((root) => analysed(root, [])) });
    await expect(adapter.analyze(sample({ domain: 'defects' }))).rejects.toThrow('does not review the defects domain');
  });

  it('fails the sample when the CLI answer is not the JSON expected', async () => {
    const notJson = new AQEAdapter({ exec: fake(() => 'Error: something broke') });
    await expect(notJson.analyze(sample())).rejects.toThrow('did not return JSON');
    await notJson.teardown();
    const noList = new AQEAdapter({ exec: fake(() => ({ status: 'failed' })) });
    await expect(noList.analyze(sample())).rejects.toThrow('no "vulnerabilities" list');
    await noList.teardown();
  });

  it('refuses a sample whose file path points outside the sample', async () => {
    const adapter = new AQEAdapter({ exec: fake((root) => analysed(root, [])) });
    await expect(adapter.analyze(sample({ files: [{ path: '../../escape.ts', content: 'x' }] }))).rejects.toThrow('leaves the sample');
    await adapter.teardown();
  });

  it('fails setup when the CLI reports no version', async () => {
    const adapter = new AQEAdapter({ exec: async () => ({ stdout: 'command not found', code: 127 }) });
    await expect(adapter.setup()).rejects.toThrow('did not report a version');
  });

  it('drops scan entries without a file or a line', () => {
    expect(findingsFromScan({ vulnerabilities: [{ type: 'x' }, { file: '/r/a.ts', line: 0 }] }, '/r', sample())).toEqual([]);
  });
});

const hasAqe = (() => {
  try {
    execFileSync('aqe', ['--version'], { stdio: 'ignore', timeout: 30_000 });
    return true;
  } catch {
    return false;
  }
})();

// Runs only where the real CLI is installed; CI does not have it
describe.skipIf(!hasAqe)('AQEAdapter against the installed aqe', () => {
  it('reports unescaped HTML at its line, and nothing on a file without one', async () => {
    const adapter = new AQEAdapter();
    await adapter.setup();
    const vulnerable = await adapter.analyze(sample({
      files: [{ path: 'src/x.ts', content: 'export function show(el: HTMLElement, req: any) {\n  el.innerHTML = req.query.html;\n}\n' }],
    }));
    expect(vulnerable.some((f) => f.category === 'CWE-79' && f.location.file === 'src/x.ts' && f.location.line_start === 2)).toBe(true);
    const plain = await adapter.analyze(sample({ files: [{ path: 'src/y.ts', content: 'export const add = (a: number, b: number) => a + b;\n' }] }));
    expect(plain).toEqual([]);
    await expect(adapter.analyze(sample({ language: 'python', files: [{ path: 'a.py', content: 'print(1)\n' }] }))).rejects.toThrow('did not analyse');
    await adapter.teardown();
  }, 120_000);
});
