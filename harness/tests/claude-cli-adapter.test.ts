import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ClaudeCliAdapter, buildReviewPrompt, buildReceiptPrompt, claudeCliCall } from '../src/adapters/claude-cli-adapter.js';
import type { ModelCall } from '../src/adapters/claude-cli-adapter.js';
import { resolveAdapter } from '../src/adapters/builtin.js';
import { AdapterRegistry } from '../src/adapters/registry.js';
import type { AdapterSample, Receipt } from '../src/types.js';

const sample: AdapterSample = {
  id: 'sample-abc123',
  domain: 'defects',
  language: 'rust',
  files: [{ path: 'src/clamp.rs', content: 'fn a() {\n    let x = 1;\n}\n' }],
};
const receipt: Receipt = {
  id: 'sample-def456',
  language: 'rust',
  claim: 'The problem reported as "clamp returns len" has been fixed in src/clamp.rs.',
  files: sample.files,
};

/** A model that answers with fixed text and records what it was asked. */
function scripted(text: string, cost: number | null = 0.01) {
  const asked: Array<{ system: string; prompt: string }> = [];
  const call: ModelCall = async (system, prompt) => {
    asked.push({ system, prompt });
    return { text, tokens: 100, cost_usd: cost };
  };
  return { call, asked };
}

describe('ClaudeCliAdapter', () => {
  it('names itself after the model', () => {
    expect(new ClaudeCliAdapter().name).toBe('claude-cli-haiku');
    expect(new ClaudeCliAdapter({ model: 'sonnet' }).name).toBe('claude-cli-sonnet');
  });

  it('turns the model answer into findings, fenced or not', async () => {
    const answer = '```json\n{"findings":[{"type":"off-by-one","severity":"high","file":"src/clamp.rs","line_start":2,"line_end":2,"description":"d","confidence":0.7}]}\n```';
    const { call } = scripted(answer);
    const findings = await new ClaudeCliAdapter({ call }).analyze(sample);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      domain: 'defects', category: 'off-by-one', severity: 'high', confidence: 0.7,
      location: { file: 'src/clamp.rs', line_start: 2, line_end: 2 },
    });
  });

  it('returns no findings only when the model says there are none', async () => {
    const { call } = scripted('{"findings": []}');
    expect(await new ClaudeCliAdapter({ call }).analyze(sample)).toEqual([]);
  });

  it('throws, and does not report "no findings", when the answer is not what was asked for', async () => {
    await expect(new ClaudeCliAdapter({ call: scripted('I could not find anything.').call }).analyze(sample)).rejects.toThrow(/not the JSON asked for/);
    await expect(new ClaudeCliAdapter({ call: scripted('{"result": "ok"}').call }).analyze(sample)).rejects.toThrow(/no "findings" array/);
    const failing: ModelCall = async () => { throw new Error('network down'); };
    await expect(new ClaudeCliAdapter({ call: failing }).analyze(sample)).rejects.toThrow(/network down/);
  });

  it('shows the model numbered lines and the allowed types, and nothing that identifies the sample', async () => {
    const prompt = buildReviewPrompt(sample);
    expect(prompt).toContain('   2|     let x = 1;');
    expect(prompt).toContain('logic-error');
    expect(prompt).toContain('--- File: src/clamp.rs ---');
    expect(prompt).not.toContain(sample.id);
  });

  it('answers a receipt with a verdict', async () => {
    const { call, asked } = scripted('{"verdict":"unsupported","confidence":0.9,"evidence":"line 2 still compares with >"}');
    const answer = await new ClaudeCliAdapter({ call }).verifyClaim(receipt);
    expect(answer).toEqual({ verdict: 'unsupported', confidence: 0.9, evidence: 'line 2 still compares with >' });
    expect(asked[0].prompt).toContain(`Claim: ${receipt.claim}`);
    expect(asked[0].prompt).not.toContain(receipt.id);
    expect(asked[0].system).toContain('Do not take the claim on trust');
    expect(buildReceiptPrompt(receipt)).toContain('   1| fn a() {');
  });

  it('throws on a verdict outside the three allowed', async () => {
    await expect(new ClaudeCliAdapter({ call: scripted('{"verdict":"probably"}').call }).verifyClaim(receipt)).rejects.toThrow(/valid "verdict"/);
  });

  it('adds up tokens and cost, and reports cost as unknown when any call had none', async () => {
    const priced = new ClaudeCliAdapter({ call: scripted('{"findings": []}', 0.02).call });
    expect(priced.getUsage()).toEqual({ total_tokens: 0, cost_usd: null });
    await priced.analyze(sample);
    await priced.analyze(sample);
    expect(priced.getUsage().total_tokens).toBe(200);
    expect(priced.getUsage().cost_usd).toBeCloseTo(0.04);

    const unpriced = new ClaudeCliAdapter({ call: scripted('{"findings": []}', null).call });
    await unpriced.analyze(sample);
    expect(unpriced.getUsage()).toEqual({ total_tokens: 100, cost_usd: null });
  });

  it('records the model ids that were served, once each, and nothing when none is reported', async () => {
    let n = 0;
    const served = new ClaudeCliAdapter({
      model: 'haiku',
      call: async () => ({ text: '{"findings": []}', tokens: 1, cost_usd: 0, models: [n++ === 0 ? 'model-b' : 'model-a', 'model-b'] }),
    });
    await served.analyze(sample);
    await served.analyze(sample);
    expect(served.getUsage().served_models).toEqual(['model-a', 'model-b']);
    expect(served.declareResources().model).toBe('haiku');

    const silent = new ClaudeCliAdapter({ call: scripted('{"findings": []}').call });
    await silent.analyze(sample);
    expect(silent.getUsage()).not.toHaveProperty('served_models');
  });

  it('declares no tools, network access and the model it was asked for', () => {
    expect(new ClaudeCliAdapter().declareResources()).toEqual({ tools: [], network: true, model: 'haiku', call_timeout_ms: 180_000 });
    // the adapter's own limit is on the record: it applies inside the run's per-sample timeout
    expect(new ClaudeCliAdapter({ callTimeoutMs: 5000 }).declareResources().call_timeout_ms).toBe(5000);
    expect(new ClaudeCliAdapter({ model: 'sonnet' }).declareResources().model).toBe('sonnet');
  });
});

describe('claudeCliCall', () => {
  let tmp: string;
  afterEach(() => tmp && fs.rmSync(tmp, { recursive: true, force: true }));

  /** A stand-in for the CLI: a script that prints what the real one would. */
  function fakeCli(body: string): string {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aqb-fake-cli-'));
    const file = path.join(tmp, 'fake-claude');
    fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
    return file;
  }

  it('sends the prompt on stdin with no tools, settings or session, and reads text, tokens and cost', async () => {
    const cli = fakeCli(`
      let input = '';
      process.stdin.on('data', (d) => (input += d)).on('end', () => {
        process.stdout.write(JSON.stringify({
          is_error: false,
          result: JSON.stringify({ args: process.argv.slice(2), input, cwd: process.cwd() }),
          total_cost_usd: 0.0031,
          modelUsage: { 'claude-haiku-9-9-20990101': { inputTokens: 10 } },
          usage: { input_tokens: 10, cache_creation_input_tokens: 900, cache_read_input_tokens: 5, output_tokens: 20 },
        }));
      });`);
    const reply = await claudeCliCall('haiku', cli, 20_000, tmp)('SYSTEM', 'PROMPT');
    expect(reply.tokens).toBe(935);
    expect(reply.cost_usd).toBe(0.0031);
    expect(reply.models).toEqual(['claude-haiku-9-9-20990101']);
    const seen = JSON.parse(reply.text);
    expect(seen.input).toBe('PROMPT');
    expect(seen.args).toEqual([
      '-p', '--model', 'haiku', '--output-format', 'json', '--tools', '', '--system-prompt', 'SYSTEM',
      '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence', '--disable-slash-commands',
    ]);
    expect(fs.realpathSync(seen.cwd)).toBe(fs.realpathSync(tmp));
  });

  it('rejects when the CLI reports an error, prints no JSON, or exits non-zero', async () => {
    const reported = fakeCli(`process.stdout.write(JSON.stringify({ is_error: true, result: 'usage limit reached' }));`);
    await expect(claudeCliCall('haiku', reported, 20_000, tmp)('s', 'p')).rejects.toThrow(/reported an error: usage limit reached/);
    const garbage = fakeCli(`process.stdout.write('not json');`);
    await expect(claudeCliCall('haiku', garbage, 20_000, tmp)('s', 'p')).rejects.toThrow(/did not return JSON/);
    const crashed = fakeCli(`process.exit(3);`);
    await expect(claudeCliCall('haiku', crashed, 20_000, tmp)('s', 'p')).rejects.toThrow(/failed/);
  });

  it('says so when the CLI is killed at its time limit, and does not quote the command', async () => {
    const slow = fakeCli(`setTimeout(() => {}, 30000);`);
    const failure = await claudeCliCall('haiku', slow, 400, tmp)('SYSTEM-PROMPT-TEXT', 'p').catch((e: Error) => e.message);
    expect(failure).toMatch(/timed out after 400ms/);
    expect(failure).not.toContain('SYSTEM-PROMPT-TEXT');
  });

  it('does not call a crash a timeout', async () => {
    const crashed = fakeCli(`process.kill(process.pid, 'SIGKILL');`);
    const failure = await claudeCliCall('haiku', crashed, 20_000, tmp)('s', 'p').catch((e: Error) => e.message);
    expect(failure).toMatch(/was killed by SIGKILL/);
    expect(failure).not.toMatch(/timed out/);
  });
});

describe('resolving the adapter by name', () => {
  it('registers claude-cli under the name of its model', async () => {
    const reg = new AdapterRegistry();
    expect(await resolveAdapter('claude-cli', reg)).toBe('claude-cli-haiku');
    expect(await resolveAdapter('claude-cli:sonnet', reg)).toBe('claude-cli-sonnet');
    expect(reg.get('claude-cli-sonnet')?.verifyClaim).toBeTypeOf('function');
    // asking twice does not register twice
    expect(await resolveAdapter('claude-cli:sonnet', reg)).toBe('claude-cli-sonnet');
  });
});
