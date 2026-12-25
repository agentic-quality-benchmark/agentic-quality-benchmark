/**
 * Unit tests for AQE adapter and LLM-raw adapter.
 * Covers: AQE mock mode, createAQEFindings, LLM prompt building,
 * response parsing, config validation, finding extraction, token tracking.
 * All external API calls are mocked -- no real LLM calls.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { AQEAdapter, createAQEFindings } from '../src/adapters/aqe-adapter.js';
import type { AQERawOutput } from '../src/adapters/aqe-adapter.js';
import {
  LLMRawAdapter, buildPrompt, parseLLMResponse,
  extractJsonFromResponse, validateLLMConfig,
} from '../src/adapters/llm-raw-adapter.js';
import type { LLMConfig, LLMCallFn } from '../src/adapters/llm-raw-adapter.js';
import type { CorpusSample } from '../src/types.js';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeSample(overrides: Partial<CorpusSample> = {}): CorpusSample {
  return {
    id: 'security-sqli-001', domain: 'security', category: 'sql-injection',
    language: 'typescript', difficulty: 3,
    files: [{ path: 'src/db.ts', content: 'const query = `SELECT * FROM users WHERE id = ${id}`;' }],
    ground_truth: {
      issues: [{ type: 'CWE-89', severity: 'high', location: { file: 'src/db.ts', line_start: 1, line_end: 1 }, description: 'SQL injection via string interpolation', fix_available: true }],
      false_positives: [],
    },
    metadata: { source: 'synthetic', sourcing_method: 'synthetic', human_verified: true, verification_date: '2026-03-01', verified_by: ['reviewer-1', 'reviewer-2'] },
    ...overrides,
  };
}

function makeLLMConfig(overrides: Partial<LLMConfig> = {}): LLMConfig {
  return { provider: 'anthropic', model: 'claude-sonnet-4-20250514', apiKey: 'test-api-key-not-real', ...overrides };
}

// ─── AQE Adapter ─────────────────────────────────────────────────────────────

describe('AQEAdapter', () => {
  let adapter: AQEAdapter;
  beforeEach(() => { adapter = new AQEAdapter(); });

  it('should have correct name and version', () => {
    expect(adapter.name).toBe('aqe');
    expect(adapter.version).toBe('3.0.0');
  });

  it('should fail, not report "no findings", in mock mode', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await adapter.setup();
    await expect(adapter.analyze(makeSample())).rejects.toThrow('it reviewed nothing');
    expect(adapter.isMockMode()).toBe(true);
    warnSpy.mockRestore();
  });

  it('should log warning during setup when MCP is unavailable', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await adapter.setup();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('AQE MCP server is not available'));
    warnSpy.mockRestore();
  });

  it('should fail the same way without calling setup first', async () => {
    await expect(adapter.analyze(makeSample())).rejects.toThrow('it reviewed nothing');
  });
});

describe('createAQEFindings', () => {
  it('should map AQE output to Finding[] with correct fields', () => {
    const raw: AQERawOutput = { results: [{
      domain: 'security', type: 'CWE-89', severity: 'high',
      location: { file: 'src/db.ts', line_start: 10, line_end: 12 },
      explanation: 'SQL injection via string interpolation', confidence: 0.95,
      suggestion: 'Use parameterized queries',
    }] };
    const findings = createAQEFindings(raw);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      id: 'aqe-finding-1', domain: 'security', category: 'CWE-89',
      severity: 'high', confidence: 0.95,
      description: 'SQL injection via string interpolation',
      suggestion: 'Use parameterized queries',
    });
    expect(findings[0].location).toEqual({ file: 'src/db.ts', line_start: 10, line_end: 12 });
  });

  it('should handle multiple findings', () => {
    const raw: AQERawOutput = { results: [
      { domain: 'security', type: 'CWE-89', severity: 'critical', location: { file: 'src/a.ts', line_start: 5, line_end: 5 }, explanation: 'Issue A', confidence: 0.9 },
      { domain: 'quality', type: 'code-smell', severity: 'low', location: { file: 'src/b.ts', line_start: 20, line_end: 25 }, explanation: 'Issue B', confidence: 0.6 },
    ] };
    const findings = createAQEFindings(raw);
    expect(findings).toHaveLength(2);
    expect(findings[0].id).toBe('aqe-finding-1');
    expect(findings[1].id).toBe('aqe-finding-2');
  });

  it('should default confidence to 0.5 when missing', () => {
    const raw: AQERawOutput = { results: [{
      domain: 'security', type: 'CWE-79', severity: 'medium',
      location: { file: 'src/xss.ts', line_start: 1, line_end: 1 },
      explanation: 'XSS vulnerability',
    }] };
    expect(createAQEFindings(raw)[0].confidence).toBe(0.5);
  });

  it('should clamp confidence to 0-1 range', () => {
    const raw: AQERawOutput = { results: [{
      domain: 'security', type: 'CWE-79', severity: 'medium',
      location: { file: 'src/xss.ts', line_start: 1, line_end: 1 },
      explanation: 'XSS vulnerability', confidence: 1.5,
    }] };
    expect(createAQEFindings(raw)[0].confidence).toBe(1);
  });

  it('should return empty array for null/undefined/invalid input', () => {
    expect(createAQEFindings(null as unknown as AQERawOutput)).toEqual([]);
    expect(createAQEFindings(undefined as unknown as AQERawOutput)).toEqual([]);
    expect(createAQEFindings({} as AQERawOutput)).toEqual([]);
    expect(createAQEFindings({ results: 'not-array' } as unknown as AQERawOutput)).toEqual([]);
  });

  it('should include column information when present', () => {
    const raw: AQERawOutput = { results: [{
      domain: 'security', type: 'CWE-89', severity: 'high',
      location: { file: 'src/db.ts', line_start: 10, line_end: 10, column_start: 5, column_end: 30 },
      explanation: 'SQL injection', confidence: 0.9,
    }] };
    expect(createAQEFindings(raw)[0].location).toEqual({
      file: 'src/db.ts', line_start: 10, line_end: 10, column_start: 5, column_end: 30,
    });
  });
});

// ─── LLM-Raw: Prompt Building ────────────────────────────────────────────────

describe('buildPrompt', () => {
  it('should include domain and file contents but never the category', () => {
    const prompt = buildPrompt(makeSample());
    expect(prompt).toContain('typescript');
    expect(prompt).toContain('security');
    expect(prompt).not.toContain('sql-injection');
    expect(prompt).not.toContain('Category hint');
    expect(prompt).toContain('src/db.ts');
    expect(prompt).toContain('SELECT * FROM users');
  });

  it('should include all files from the sample', () => {
    const prompt = buildPrompt(makeSample({
      files: [{ path: 'src/a.ts', content: 'file-a-content' }, { path: 'src/b.ts', content: 'file-b-content' }],
    }));
    expect(prompt).toContain('src/a.ts');
    expect(prompt).toContain('file-a-content');
    expect(prompt).toContain('src/b.ts');
    expect(prompt).toContain('file-b-content');
  });

  it('should include file delimiters', () => {
    const prompt = buildPrompt(makeSample());
    expect(prompt).toContain('--- File: src/db.ts ---');
    expect(prompt).toContain('--- End of file ---');
  });

  it('should include JSON format instructions', () => {
    const prompt = buildPrompt(makeSample());
    expect(prompt).toContain('findings');
    expect(prompt).toContain('JSON');
  });
});

// ─── LLM-Raw: Response Parsing ──────────────────────────────────────────────

describe('extractJsonFromResponse', () => {
  it('should parse plain JSON', () => {
    expect(extractJsonFromResponse('{"findings": [{"type": "CWE-89"}]}')).toEqual({ findings: [{ type: 'CWE-89' }] });
  });

  it('should extract JSON from markdown code fences', () => {
    expect(extractJsonFromResponse('```json\n{"findings": [{"type": "CWE-79"}]}\n```')).toEqual({ findings: [{ type: 'CWE-79' }] });
  });

  it('should extract JSON from bare code fences', () => {
    expect(extractJsonFromResponse('```\n{"findings": []}\n```')).toEqual({ findings: [] });
  });

  it('should extract JSON from surrounding text', () => {
    expect(extractJsonFromResponse('Analysis:\n{"findings": [{"type": "bug"}]}\nDone.')).toEqual({ findings: [{ type: 'bug' }] });
  });

  it('should return null for empty/null/undefined input', () => {
    expect(extractJsonFromResponse('')).toBeNull();
    expect(extractJsonFromResponse(null as unknown as string)).toBeNull();
    expect(extractJsonFromResponse(undefined as unknown as string)).toBeNull();
  });

  it('should return null for completely non-JSON text', () => {
    expect(extractJsonFromResponse('no json here at all')).toBeNull();
  });
});

describe('parseLLMResponse', () => {
  it('should parse valid response with findings array', () => {
    const resp = JSON.stringify({ findings: [{ type: 'CWE-89', severity: 'high', file: 'src/db.ts', line_start: 10, line_end: 10, description: 'SQL injection', confidence: 0.9 }] });
    const result = parseLLMResponse(resp);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ type: 'CWE-89' });
  });

  it('should return empty findings for malformed response', () => {
    expect(parseLLMResponse('this is not json at all')).toEqual({ findings: [] });
  });

  it('should return empty findings for empty string', () => {
    expect(parseLLMResponse('')).toEqual({ findings: [] });
  });

  it('should handle response with markdown code block', () => {
    const resp = 'Here is the analysis:\n```json\n{"findings": [{"type": "null-deref"}]}\n```';
    expect(parseLLMResponse(resp).findings).toHaveLength(1);
  });

  it('should handle response where root is an array', () => {
    expect(parseLLMResponse(JSON.stringify([{ type: 'a' }, { type: 'b' }])).findings).toHaveLength(2);
  });

  it('should handle response with no findings key', () => {
    expect(parseLLMResponse(JSON.stringify({ results: [1, 2, 3] })).findings).toEqual([]);
  });
});

// ─── LLM-Raw: Config Validation ─────────────────────────────────────────────

describe('validateLLMConfig', () => {
  it('should accept a valid config', () => {
    const r = validateLLMConfig(makeLLMConfig());
    expect(r.valid).toBe(true);
    expect(r.errors).toHaveLength(0);
  });

  it('should reject null config', () => {
    const r = validateLLMConfig(null);
    expect(r.valid).toBe(false);
    expect(r.errors).toContain('Config must be a non-null object');
  });

  it('should reject missing provider', () => {
    expect(validateLLMConfig({ model: 'gpt-4', apiKey: 'key' }).errors[0]).toContain('provider');
  });

  it('should reject invalid provider', () => {
    expect(validateLLMConfig({ provider: 'invalid', model: 'x', apiKey: 'key' }).valid).toBe(false);
  });

  it('should reject missing model', () => {
    expect(validateLLMConfig({ provider: 'openai', apiKey: 'key' }).errors.some((e: string) => e.includes('model'))).toBe(true);
  });

  it('should reject empty model string', () => {
    expect(validateLLMConfig({ provider: 'openai', model: '', apiKey: 'key' }).errors.some((e: string) => e.includes('model'))).toBe(true);
  });

  it('should require baseUrl for custom provider', () => {
    expect(validateLLMConfig({ provider: 'custom', model: 'm', apiKey: 'k' }).errors.some((e: string) => e.includes('baseUrl'))).toBe(true);
  });

  it('should accept custom provider with baseUrl', () => {
    expect(validateLLMConfig({ provider: 'custom', model: 'm', apiKey: 'k', baseUrl: 'http://localhost' }).valid).toBe(true);
  });

  it('should reject negative maxTokens', () => {
    expect(validateLLMConfig({ ...makeLLMConfig(), maxTokens: -1 }).errors.some((e: string) => e.includes('maxTokens'))).toBe(true);
  });

  it('should reject temperature > 2', () => {
    expect(validateLLMConfig({ ...makeLLMConfig(), temperature: 3 }).errors.some((e: string) => e.includes('temperature'))).toBe(true);
  });

  it('should accept valid temperature', () => {
    expect(validateLLMConfig({ ...makeLLMConfig(), temperature: 0.7 }).valid).toBe(true);
  });
});

// ─── LLM-Raw: Adapter Integration ───────────────────────────────────────────

describe('LLMRawAdapter', () => {
  it('should have correct name and version', () => {
    const adapter = new LLMRawAdapter(makeLLMConfig());
    expect(adapter.name).toBe('llm-raw');
    expect(adapter.version).toBe('1.0.0');
  });

  it('should analyze a sample using injected LLM call', async () => {
    const mockCall: LLMCallFn = vi.fn().mockResolvedValue({
      content: JSON.stringify({ findings: [{ type: 'CWE-89', severity: 'high', file: 'src/db.ts', line_start: 1, line_end: 1, description: 'SQL injection via template literal', confidence: 0.95 }] }),
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    });
    const adapter = new LLMRawAdapter(makeLLMConfig(), mockCall);
    const findings = await adapter.analyze(makeSample());
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ category: 'CWE-89', severity: 'high', description: 'SQL injection via template literal' });
    expect(mockCall).toHaveBeenCalledOnce();
  });

  it('should fail, not report "no findings", when the answer holds no findings JSON', async () => {
    for (const content of ['I cannot analyze this code properly.', '{"note": "nothing here"}', '']) {
      const mockCall: LLMCallFn = vi.fn().mockResolvedValue({ content });
      const adapter = new LLMRawAdapter(makeLLMConfig(), mockCall);
      await expect(adapter.analyze(makeSample())).rejects.toThrow('no "findings" JSON');
    }
  });

  it('should accept an explicit empty list as "no findings"', async () => {
    for (const content of ['{"findings": []}', '[]']) {
      const mockCall: LLMCallFn = vi.fn().mockResolvedValue({ content });
      const adapter = new LLMRawAdapter(makeLLMConfig(), mockCall);
      expect(await adapter.analyze(makeSample())).toEqual([]);
    }
  });

  it('should fail, not report "no findings", when the LLM call throws', async () => {
    const mockCall: LLMCallFn = vi.fn().mockRejectedValue(new Error('Rate limited'));
    const adapter = new LLMRawAdapter(makeLLMConfig(), mockCall);
    await expect(adapter.analyze(makeSample())).rejects.toThrow('LLM call failed: Rate limited');
  });

  it('should fail when no call function is injected and the API is not implemented', async () => {
    const adapter = new LLMRawAdapter(makeLLMConfig());
    await expect(adapter.analyze(makeSample())).rejects.toThrow('LLM call failed');
  });

  it('should track token usage across multiple calls', async () => {
    const mockCall: LLMCallFn = vi.fn().mockResolvedValue({
      content: '{"findings": []}',
      usage: { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300 },
    });
    const adapter = new LLMRawAdapter(makeLLMConfig(), mockCall);
    await adapter.analyze(makeSample());
    await adapter.analyze(makeSample());
    const usage = adapter.getTokenUsage();
    expect(usage.prompt_tokens).toBe(400);
    expect(usage.completion_tokens).toBe(200);
    expect(usage.total_tokens).toBe(600);
  });

  it('should reset token usage', async () => {
    const mockCall: LLMCallFn = vi.fn().mockResolvedValue({
      content: '{"findings": []}', usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    });
    const adapter = new LLMRawAdapter(makeLLMConfig(), mockCall);
    await adapter.analyze(makeSample());
    adapter.resetTokenUsage();
    expect(adapter.getTokenUsage().total_tokens).toBe(0);
  });

  it('should handle LLM response with markdown code blocks', async () => {
    const mockCall: LLMCallFn = vi.fn().mockResolvedValue({
      content: 'Analysis:\n```json\n{"findings": [{"type": "CWE-79", "severity": "medium", "file": "src/render.ts", "line_start": 5, "line_end": 5, "description": "XSS via innerHTML", "confidence": 0.8}]}\n```\nDone.',
    });
    const adapter = new LLMRawAdapter(makeLLMConfig(), mockCall);
    const findings = await adapter.analyze(makeSample());
    expect(findings).toHaveLength(1);
    expect(findings[0].category).toBe('CWE-79');
  });

  it('should throw on setup with invalid config', async () => {
    const adapter = new LLMRawAdapter({ provider: 'invalid' as 'anthropic', model: '' });
    await expect(adapter.setup()).rejects.toThrow('Invalid LLM config');
  });
});
