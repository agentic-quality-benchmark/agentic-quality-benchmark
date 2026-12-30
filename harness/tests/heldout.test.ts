/**
 * The sealed held-out set.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  canonicalBundle, checkCommitment, commitmentOf, generateKey, heldOutGap, openHeldOut, overlapWithPublic,
  parseKey, sealHeldOut, selectHeldOut,
} from '../src/heldout.js';
import { countsOf, heldOutCommand } from '../src/cli/heldout-command.js';
import { failureKind, failuresByKind, publicError } from '../src/cli/shared.js';
import { parseCliArgs } from '../src/cli.js';
import { registry } from '../src/adapters/registry.js';
import { loadCorpusFromDirectory } from '../src/corpus/loader.js';
import { samplePath, serialiseSample } from '../src/importers/common.js';
import type { CorpusSample } from '../src/types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CORPUS = path.resolve(here, '..', '..', 'corpus', 'v0.1');
const publicSamples = loadCorpusFromDirectory(CORPUS);

/** Samples no public sample shares a source or a file with. */
function fresh(count: number): CorpusSample[] {
  return publicSamples.filter((s) => s.domain === 'contracts').slice(0, count).map((s, i) => ({
    ...s,
    files: s.files.map((f) => ({ ...f, content: `${f.content}\n// held-out variant ${i}\n` })),
  }));
}

const dirs: string[] = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqb-ho-test-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  registry.clear();
});

describe('sealing', () => {
  const key = parseKey(generateKey());
  const samples = fresh(4);

  it('opens to the samples that were sealed', () => {
    const sealed = sealHeldOut(samples, key);
    expect(canonicalBundle(openHeldOut(sealed, key)).equals(canonicalBundle(samples))).toBe(true);
  });

  it('does not show sample content in the sealed file', () => {
    const sealed = sealHeldOut(samples, key);
    expect(sealed.includes(Buffer.from(samples[0].id))).toBe(false);
    expect(sealed.includes(Buffer.from('held-out variant'))).toBe(false);
  });

  it('gives a different file each time, so equal sets cannot be recognised', () => {
    expect(sealHeldOut(samples, key).equals(sealHeldOut(samples, key))).toBe(false);
  });

  it('refuses the wrong key and a changed file', () => {
    const sealed = sealHeldOut(samples, key);
    expect(() => openHeldOut(sealed, parseKey(generateKey()))).toThrow('wrong key, or the file was changed');
    const changed = Buffer.from(sealed);
    changed[changed.length - 1] ^= 1;
    expect(() => openHeldOut(changed, key)).toThrow('wrong key, or the file was changed');
    expect(() => openHeldOut(Buffer.from('plain text'), key)).toThrow('not a sealed held-out file');
  });

  it('rejects a key that is not 64 hex characters', () => {
    expect(() => parseKey('abc')).toThrow('64 hex characters');
    expect(generateKey()).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is independent of the order the samples are given in', () => {
    expect(canonicalBundle([...samples].reverse()).equals(canonicalBundle(samples))).toBe(true);
  });
});

describe('commitment', () => {
  const key = parseKey(generateKey());
  const samples = fresh(4);
  const sealed = sealHeldOut(samples, key);
  const commitment = commitmentOf(samples, sealed, '2026-12-26');

  it('counts the set without showing it', () => {
    expect(commitment.samples).toBe(4);
    expect(commitment.by_domain).toEqual({ contracts: 4 });
    expect(JSON.stringify(commitment)).not.toContain(samples[0].id);
  });

  it('agrees with the set it was made for', () => {
    expect(checkCommitment(samples, sealed, commitment)).toEqual([]);
  });

  it('notices a changed set and a re-sealed file', () => {
    const edited = samples.map((s, i) => (i === 0 ? { ...s, difficulty: 5 as const } : s));
    expect(checkCommitment(edited, sealed, commitment).join(' ')).toContain('samples are not the ones');
    expect(checkCommitment(samples, sealHeldOut(samples, key), commitment).join(' ')).toContain('sealed file is not the one');
  });
});

describe('overlap with the public corpus', () => {
  it('finds nothing for new material', () => {
    expect(overlapWithPublic(fresh(3), publicSamples)).toEqual([]);
  });

  it('finds a sample whose file is already public', () => {
    const copy = publicSamples.find((s) => s.domain === 'contracts')!;
    expect(overlapWithPublic([copy], publicSamples)[0]).toContain('same content');
  });

  it('finds a sample taken from the same upstream source', () => {
    const real = publicSamples.find((s) => s.metadata.source.startsWith('swe-rebench-v2:'))!;
    const disguised = { ...real, files: real.files.map((f) => ({ ...f, content: `${f.content}\n` })) };
    expect(overlapWithPublic([disguised], publicSamples)[0]).toContain('is in the public corpus');
  });
});

describe('choosing the set', () => {
  const candidates = [...fresh(8), ...publicSamples.filter((s) => s.domain === 'quality').slice(0, 3)];

  it('drops candidates that are public and keeps the rest', () => {
    const chosen = selectHeldOut(candidates, publicSamples, parseKey(generateKey()));
    expect(chosen.map((s) => s.id).sort()).toEqual(fresh(8).map((s) => s.id).sort());
  });

  it('takes the same subset for the same key and another for another key', () => {
    const key = parseKey('ab'.repeat(32));
    const first = selectHeldOut(candidates, publicSamples, key, 4).map((s) => s.id);
    expect(selectHeldOut([...candidates].reverse(), publicSamples, key, 4).map((s) => s.id)).toEqual(first);
    const others = ['cd', 'ef', '12', '34'].map((b) => selectHeldOut(candidates, publicSamples, parseKey(b.repeat(32)), 4).map((s) => s.id).join());
    expect(others.some((o) => o !== first.join())).toBe(true);
  });
});

describe('choosing the set with the public mix', () => {
  it('takes of each kind at most the given share of what the public corpus holds, and no other kind', () => {
    const key = parseKey('ab'.repeat(32));
    const contracts = publicSamples.filter((s) => s.domain === 'contracts');
    const clean = contracts.filter((s) => s.ground_truth.issues.length === 0).length;
    const candidates = [
      ...contracts.map((s, i) => ({ ...s, id: `${s.id}-x`, files: s.files.map((f) => ({ ...f, content: `${f.content}\n// other ${i}\n` })) })),
      { ...contracts[0], id: 'odd-1', domain: 'no-such-domain' as never, files: [{ path: 'a', content: 'unique one' }] },
    ];
    const chosen = selectHeldOut(candidates, publicSamples, key, undefined, 0.4);
    expect(chosen.every((s) => s.domain === 'contracts')).toBe(true);
    expect(chosen.filter((s) => s.ground_truth.issues.length === 0)).toHaveLength(Math.floor(clean * 0.4));
    expect(chosen.filter((s) => s.ground_truth.issues.length > 0)).toHaveLength(Math.floor((contracts.length - clean) * 0.4));
  });
});

describe('adding to a set that exists', () => {
  it('counts kept samples towards the share, and drops candidates that repeat one', () => {
    const key = parseKey('ab'.repeat(32));
    const contracts = publicSamples.filter((s) => s.domain === 'contracts');
    const flawed = contracts.filter((s) => s.ground_truth.issues.length > 0);
    const variant = (s: CorpusSample, tag: string): CorpusSample => ({
      ...s, id: `${s.id}-${tag}`, files: s.files.map((f) => ({ ...f, content: `${f.content}\n// ${tag}\n` })),
    });
    const kept = flawed.slice(0, 3).map((s) => variant(s, 'kept'));
    const candidates = [...contracts.map((s) => variant(s, 'new')), ...kept.map((s) => ({ ...s, id: `${s.id}-again` }))];
    const room = Math.floor(flawed.length * 0.4);
    const added = selectHeldOut(candidates, publicSamples, key, undefined, 0.4, kept);
    expect(added.filter((s) => s.ground_truth.issues.length > 0)).toHaveLength(room - kept.length);
    expect(added.some((s) => s.id.endsWith('-again'))).toBe(false);
    const alone = selectHeldOut(candidates, publicSamples, key, undefined, 0.4);
    expect(alone.filter((s) => s.ground_truth.issues.length > 0)).toHaveLength(room);
  });
});

describe('public against held-out', () => {
  it('flags a recall that is clearly better on public samples', () => {
    const [recall] = heldOutGap({ found: 80, missed: 20, clean: 50, clean_flagged: 5 }, { found: 40, missed: 60, clean: 50, clean_flagged: 5 });
    expect(recall.difference).toBeCloseTo(0.4);
    expect(recall.p_value).toBeLessThan(0.001);
    expect(recall.public_better_beyond_chance).toBe(true);
  });

  it('does not flag a small difference, or a held-out score that is better', () => {
    const close = heldOutGap({ found: 50, missed: 50, clean: 40, clean_flagged: 8 }, { found: 47, missed: 53, clean: 40, clean_flagged: 9 });
    expect(close.map((l) => l.public_better_beyond_chance)).toEqual([false, false]);
    const better = heldOutGap({ found: 20, missed: 80, clean: 40, clean_flagged: 30 }, { found: 70, missed: 30, clean: 40, clean_flagged: 2 });
    expect(better.map((l) => l.public_better_beyond_chance)).toEqual([false, false]);
  });

  it('flags a fabrication rate that is clearly worse on held-out samples', () => {
    const [, fabrication] = heldOutGap({ found: 1, missed: 1, clean: 100, clean_flagged: 5 }, { found: 1, missed: 1, clean: 100, clean_flagged: 40 });
    expect(fabrication.public_better_beyond_chance).toBe(true);
  });

  it('gives no p-value when one side has nothing to compare', () => {
    const [recall, fabrication] = heldOutGap({ found: 0, missed: 0, clean: 0, clean_flagged: 0 }, { found: 3, missed: 1, clean: 5, clean_flagged: 1 });
    expect(recall.p_value).toBeNull();
    expect(fabrication.p_value).toBeNull();
  });

  it('reads the counts from a results file', () => {
    const counts = countsOf({
      matches: { true_positives: [{}, {}], false_positives: [], false_negatives: [{}], true_negatives: 3 },
      metrics: { fabrication_rate: 0.25, clean_samples_evaluated: 4 },
    } as never);
    expect(counts).toEqual({ found: 2, missed: 1, clean: 4, clean_flagged: 1 });
  });
});

describe('why samples failed', () => {
  it('is reported as a kind and a count, never as the message', () => {
    expect(failureKind('Timed out after 240000ms')).toBe('timeout');
    expect(failureKind('claude did not return JSON')).toBe('unreadable reply');
    expect(failureKind('claude failed: Command failed: claude -p secret-sample-text')).toBe('tool error');
    // the messages the adapters really throw
    expect(failureKind('claude timed out after 180000ms')).toBe('timeout');
    expect(failureKind('Timed out after 240000ms (adapter process killed)')).toBe('timeout');
    expect(failureKind('model answer was not the JSON asked for')).toBe('unreadable reply');
    expect(failureKind('model answer has no "findings" array')).toBe('unreadable reply');
    expect(failureKind('LLM answer held no "findings" JSON')).toBe('unreadable reply');
    expect(failureKind('adapter process ended (signal SIGKILL)')).toBe('tool error');
    expect(failureKind('adapter process ended (signal SIGTERM)')).toBe('tool error');
    expect(failureKind('claude was killed by SIGSEGV')).toBe('tool error');
    expect(failureKind('model answer has no valid "verdict"')).toBe('unreadable reply');
    expect(failureKind('aqe returned no "vulnerabilities" list')).toBe('unreadable reply');
    expect(failuresByKind([{ error: 'Timed out' }, { error: 'timeout' }, { error: 'boom' }])).toEqual({ timeout: 2, 'tool error': 1 });
  });
});

describe('a failure message in a published results file', () => {
  it('keeps the last part of an absolute path and drops the rest', () => {
    const out = publicError('/Users/someone/.local/bin/claude failed: ENOENT, cwd /private/var/folders/ab/T/aqb-claude-cli-x1');
    expect(out).toBe('<path>/claude failed: ENOENT, cwd <path>/aqb-claude-cli-x1');
    expect(publicError('C:\\Users\\someone\\tool.exe was killed by SIGKILL')).toBe('<path>/tool.exe was killed by SIGKILL');
  });

  it('leaves relative paths, URLs and plain text alone, and cuts long text', () => {
    expect(publicError('claude timed out after 240000ms')).toBe('claude timed out after 240000ms');
    expect(publicError('no such file src/app/main.py')).toBe('no such file src/app/main.py');
    expect(publicError('503 from https://api.example.com/v1/messages')).toBe('503 from https://api.example.com/v1/messages');
    expect(publicError('x'.repeat(500))).toHaveLength(300);
  });
});

describe('aqb held-out commands', () => {
  const run = (argv: string[]) => heldOutCommand(parseCliArgs(argv));
  const plainDir = (samples: CorpusSample[]) => {
    const dir = tmp();
    for (const sample of samples) {
      fs.mkdirSync(path.dirname(samplePath(dir, sample)), { recursive: true });
      fs.writeFileSync(samplePath(dir, sample), serialiseSample(sample));
    }
    return dir;
  };

  it('writes a key once and never over an existing one', async () => {
    const key = path.join(tmp(), 'k', 'held-out.key');
    await run(['held-out-keygen', '--key', key]);
    expect(fs.statSync(key).mode & 0o777).toBe(0o600);
    await expect(run(['held-out-keygen', '--key', key])).rejects.toThrow('Refusing to overwrite');
  });

  it('seals, opens and runs: the run prints totals and no sample', async () => {
    const work = tmp();
    const key = path.join(work, 'held-out.key');
    const sealed = path.join(work, 'set.sealed');
    const samples = fresh(6);
    await run(['held-out-keygen', '--key', key]);
    const report = await run(['held-out-seal', '--source', plainDir(samples), '--corpus', CORPUS, '--key', key, '--output', sealed]);
    expect(report).toContain('Sealed 6 samples');
    expect(JSON.parse(fs.readFileSync(`${sealed}.commitment.json`, 'utf-8')).samples).toBe(6);

    const opened = path.join(work, 'opened');
    await run(['held-out-open', '--input', sealed, '--key', key, '--output', opened]);
    expect(loadCorpusFromDirectory(opened)).toHaveLength(6);
    await expect(run(['held-out-open', '--input', sealed, '--key', key, '--output', opened])).rejects.toThrow('not empty');

    const publicResults = path.join(work, 'public.json');
    fs.writeFileSync(publicResults, JSON.stringify({
      tool: 'blind', version: '1', matches: { true_positives: [], false_positives: [], false_negatives: [{}, {}], true_negatives: 1 },
      metrics: { fabrication_rate: 0, clean_samples_evaluated: 1 },
    }));
    const before = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('aqb-held-out-')));
    const out = await run(['held-out-run', '--input', sealed, '--key', key, '--adapter', 'blind', '--against', publicResults, '--format', 'json', '--in-process']);
    const summary = JSON.parse(out);
    expect(summary.held_out.samples_scored).toBe(6);
    // cost is carried through; the blind tool reports none, which is "unknown", not zero
    expect(summary.usage).toEqual({ reported: false, total_tokens: null, cost_usd: null });
    expect(summary.held_out.failures).toEqual({});
    // the limits the run used are on the record, so two runs can be compared
    expect(summary.budget).toEqual({ timeout_ms: 30000, concurrency: 4, retries: 2, adapter_call_timeout_ms: null });
    expect(summary.gap.map((l: { measure: string }) => l.measure)).toEqual(['recall', 'fabrication rate']);
    for (const sample of samples) expect(out).not.toContain(sample.id);
    expect(out).not.toContain('held-out variant');
    // the opened copy the run used is gone
    expect(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('aqb-held-out-') && !before.has(n))).toEqual([]);
  });

  it('a run where every sample fails still prints no id, content or error message', async () => {
    const work = tmp();
    const key = path.join(work, 'held-out.key');
    const sealed = path.join(work, 'set.sealed');
    const samples = fresh(6);
    await run(['held-out-keygen', '--key', key]);
    await run(['held-out-seal', '--source', plainDir(samples), '--corpus', CORPUS, '--key', key, '--output', sealed]);
    let n = 0;
    registry.register({
      name: 'leaky', version: '1',
      analyze: async (sample) => {
        const reason = ['Timed out', 'could not parse', 'boom'][n++ % 3];
        throw new Error(`${reason} LEAKMARK ${sample.id} ${sample.files[0].content.slice(0, 80)}`);
      },
    });
    for (const format of ['json', 'table']) {
      n = 0;
      const out = await run(['held-out-run', '--input', sealed, '--key', key, '--adapter', 'leaky', '--format', format, '--in-process', '--retries', '0']);
      expect(out).not.toContain('LEAKMARK');
      expect(out).not.toContain('held-out variant');
      for (const sample of samples) expect(out).not.toContain(sample.id);
      if (format === 'json') {
        expect(JSON.parse(out).held_out.failures).toEqual({ timeout: 2, 'unreadable reply': 2, 'tool error': 2 });
      } else {
        expect(out).toContain('0 scored, 6 failed');
      }
    }
  });

  it('refuses to seal samples that are already public', async () => {
    const work = tmp();
    const key = path.join(work, 'held-out.key');
    await run(['held-out-keygen', '--key', key]);
    const source = plainDir(publicSamples.filter((s) => s.domain === 'contracts').slice(0, 2));
    await expect(run(['held-out-seal', '--source', source, '--corpus', CORPUS, '--key', key, '--output', path.join(work, 's')]))
      .rejects.toThrow('already public');
  });

  it('refuses a set that no longer matches its commitment', async () => {
    const work = tmp();
    const key = path.join(work, 'held-out.key');
    const sealed = path.join(work, 'set.sealed');
    await run(['held-out-keygen', '--key', key]);
    await run(['held-out-seal', '--source', plainDir(fresh(3)), '--corpus', CORPUS, '--key', key, '--output', sealed]);
    fs.writeFileSync(sealed, sealHeldOut(fresh(2), parseKey(fs.readFileSync(key, 'utf-8'))));
    await expect(run(['held-out-open', '--input', sealed, '--key', key, '--output', path.join(work, 'o')])).rejects.toThrow('does not match its commitment');
  });
});
