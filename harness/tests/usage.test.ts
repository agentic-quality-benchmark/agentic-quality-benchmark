import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';

import { runEvaluation } from '../src/runner.js';
import { registry } from '../src/adapters/registry.js';
import { LLMRawAdapter } from '../src/adapters/llm-raw-adapter.js';
import { formatUsageLine } from '../src/cli.js';
import type { AQBToolAdapter } from '../src/types.js';

const corpusDir = path.resolve(__dirname, '..', '..', 'corpus', 'v0.1');
const run = (adapter: AQBToolAdapter) => {
  registry.register(adapter);
  return runEvaluation({ adapter: adapter.name, corpusDir, concurrency: 2, timeout: 5000, limit: 4 });
};

describe('run cost', () => {
  afterEach(() => registry.clear());

  it('is unknown, not zero, when the adapter reports no usage', async () => {
    const r = await run({ name: 'no-usage', version: '1', analyze: async () => [] });
    expect(r.usage).toEqual({ reported: false, total_tokens: null, cost_usd: null });
    expect(r.scorecard.usage?.reported).toBe(false);
    expect(formatUsageLine(r.usage)).toMatch(/unknown, not zero/);
  });

  it('comes from the adapter when it reports usage', async () => {
    const r = await run({
      name: 'with-usage', version: '1', analyze: async () => [],
      getUsage: () => ({ total_tokens: 1200, cost_usd: 0.42 }),
    });
    expect(r.usage).toEqual({ reported: true, total_tokens: 1200, cost_usd: 0.42 });
    expect(r.scorecard.aggregate.token_cost_usd).toBe(0.42);
    expect(formatUsageLine(r.usage)).toBe('Cost: $0.4200 (1200 tokens)');
  });

  it('the LLM adapter prices its tokens when pricing is configured', async () => {
    const call = async () => ({
      content: '{"findings": []}',
      usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
    });
    const base = { provider: 'custom' as const, model: 'm', apiKey: 'k', baseUrl: 'http://localhost' };

    const priced = new LLMRawAdapter(
      { ...base, pricing: { input_per_mtok_usd: 3, output_per_mtok_usd: 15 } },
      call,
    );
    const r = await run(priced);
    // 4 samples: 4000 in, 2000 out -> 4000*3/1e6 + 2000*15/1e6 = 0.042
    expect(r.usage.total_tokens).toBe(6000);
    expect(r.usage.cost_usd).toBeCloseTo(0.042, 6);
    registry.clear();

    const r2 = await run(new LLMRawAdapter(base, call));
    expect(r2.usage).toEqual({ reported: true, total_tokens: 6000, cost_usd: null });
    expect(formatUsageLine(r2.usage)).toMatch(/no price configured/);
  });
});
