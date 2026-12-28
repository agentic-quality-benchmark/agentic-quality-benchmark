/**
 * LLM-Raw Adapter (STUB — requires LLM API call function injection)
 *
 * Sends corpus sample code to any LLM API and parses the natural language
 * response into structured AQB findings. This is the most flexible adapter
 * — it works with any LLM that accepts text prompts and returns text.
 *
 * STATUS: Requires a `callLLM` function to be injected via constructor.
 * No default API implementation is provided — callers must supply their
 * own HTTP client for Anthropic/OpenAI/custom endpoints.
 *
 * Pipeline:
 *   1. Build a structured prompt from the sample's files and domain
 *   2. Call the LLM API via injected callLLM function
 *   3. Parse the JSON response (handling markdown fences, malformed output)
 *   4. Map extracted objects into validated Finding[]
 *   5. Track token usage for cost-efficiency metrics
 */

import { BaseAdapter } from './base-adapter.js';
import { issueTypesFor } from '../issue-types.js';
import { normalizeGenericJson } from './normalizer.js';
import type { RawToolOutput, FieldMappings } from './normalizer.js';
import type { AdapterSample, Finding, Domain, AdapterUsage, DeclaredResources } from '../types.js';

// ─── Configuration ───────────────────────────────────────────────────────────

/** Supported LLM provider identifiers. */
export type LLMProvider = 'anthropic' | 'openai' | 'custom';

/** Configuration for the LLM-raw adapter. */
export interface LLMConfig {
  /** LLM provider to call. */
  provider: LLMProvider;
  /** Model identifier (e.g. "claude-sonnet-4-20250514", "gpt-4o"). */
  model: string;
  /** API key. Falls back to env vars ANTHROPIC_API_KEY / OPENAI_API_KEY. */
  apiKey?: string;
  /** Base URL override for custom providers. */
  baseUrl?: string;
  /** System prompt override. Uses a sensible default when omitted. */
  systemPrompt?: string;
  /** Max tokens for the LLM response. Default: 4096. */
  maxTokens?: number;
  /** Sampling temperature, passed to the call function. Unset: whatever that function does. */
  temperature?: number;
  /** Prices in USD per million tokens. Without it, cost is reported as unknown. */
  pricing?: { input_per_mtok_usd: number; output_per_mtok_usd: number };
}

/** Token usage statistics returned by the LLM API. */
export interface TokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

/** Callable LLM function — injected for testing and flexibility. */
export type LLMCallFn = (
  prompt: string,
  systemPrompt: string,
  config: LLMConfig,
) => Promise<{ content: string; usage?: TokenUsage }>;

// ─── Constants ───────────────────────────────────────────────────────────────

const DEFAULT_MAX_TOKENS = 4096;

const DEFAULT_SYSTEM_PROMPT = `You are a code analysis expert. Analyze the provided code for bugs, security vulnerabilities, quality issues, and other defects.

Respond ONLY with a JSON object in this exact format — no other text:
{
  "findings": [
    {
      "type": "CWE-XXX or category name",
      "severity": "critical|high|medium|low|info",
      "file": "file path",
      "line_start": 10,
      "line_end": 10,
      "description": "Clear explanation of the issue",
      "confidence": 0.9
    }
  ]
}

If no issues are found, respond with: { "findings": [] }`;

/** Field mappings from LLM JSON output to AQB Finding fields. */
const LLM_FIELD_MAPPINGS: FieldMappings = {
  items: 'findings',
  category: 'type',
  severity: 'severity',
  confidence: 'confidence',
  defaultConfidence: 0.5,
  file: 'file',
  lineStart: 'line_start',
  lineEnd: 'line_end',
  description: 'description',
};

// ─── Prompt Builder ──────────────────────────────────────────────────────────

/**
 * Build the user prompt from a corpus sample.
 *
 * Includes:
 *   - Sample domain for context (never the category: that is the answer)
 *   - All file contents with clear delimiters
 *   - Instruction to analyze for the specific domain
 */
export function buildPrompt(sample: AdapterSample): string {
  const types = issueTypesFor(sample.domain);
  const parts: string[] = [
    `Analyze the following ${sample.language} code for ${sample.domain} issues.`,
    types.length > 0
      ? `Use one of these values for "type"${sample.domain === 'security' ? ' (or another CWE id)' : ''}: ${types.join(', ')}.`
      : '',
    'The code may contain several issues or none. Report only issues you can point to.',
    '',
  ];

  for (const file of sample.files) {
    parts.push(`--- File: ${file.path} ---`);
    parts.push(file.content);
    parts.push('--- End of file ---');
    parts.push('');
  }

  parts.push(
    'Respond with a JSON object containing a "findings" array. ' +
    'Each finding must have: type, severity, file, line_start, line_end, description, confidence.',
  );

  return parts.join('\n');
}

// ─── Response Parser ─────────────────────────────────────────────────────────

/**
 * Extract JSON from an LLM response string.
 *
 * Handles:
 *   - Plain JSON
 *   - JSON wrapped in markdown code fences (```json ... ``` or ``` ... ```)
 *   - Responses with leading/trailing text around the JSON
 *
 * Returns null if no valid JSON can be extracted.
 */
export function extractJsonFromResponse(response: string): unknown | null {
  if (!response || typeof response !== 'string') {
    return null;
  }

  const trimmed = response.trim();

  // Try direct parse first
  try {
    return JSON.parse(trimmed);
  } catch {
    // Not plain JSON — try other strategies
  }

  // Try extracting from markdown code fences
  const fencePattern = /```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/;
  const fenceMatch = trimmed.match(fencePattern);
  if (fenceMatch?.[1]) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      // Fenced content wasn't valid JSON
    }
  }

  // Try finding the first { ... } block (greedy for outermost braces)
  const braceStart = trimmed.indexOf('{');
  const braceEnd = trimmed.lastIndexOf('}');
  if (braceStart !== -1 && braceEnd > braceStart) {
    try {
      return JSON.parse(trimmed.slice(braceStart, braceEnd + 1));
    } catch {
      // Brace extraction failed
    }
  }

  return null;
}

/**
 * Parse an LLM response into a structured findings object.
 *
 * Returns an object with a `findings` array suitable for normalizeGenericJson,
 * or an empty-findings object if parsing fails.
 */
export function parseLLMResponse(response: string): { findings: unknown[] } {
  const parsed = extractJsonFromResponse(response);

  if (parsed === null || typeof parsed !== 'object') {
    return { findings: [] };
  }

  const obj = parsed as Record<string, unknown>;

  // If the response has a findings array, use it
  if (Array.isArray(obj.findings)) {
    return { findings: obj.findings };
  }

  // If the response itself is an array, treat it as findings
  if (Array.isArray(parsed)) {
    return { findings: parsed };
  }

  return { findings: [] };
}

// ─── Config Validation ───────────────────────────────────────────────────────

/** Errors found during config validation. */
export interface ConfigValidationResult {
  valid: boolean;
  errors: string[];
}

/**
 * Validate an LLMConfig object.
 * Checks required fields, valid provider, and API key availability.
 */
export function validateLLMConfig(config: unknown): ConfigValidationResult {
  const errors: string[] = [];

  if (!config || typeof config !== 'object') {
    return { valid: false, errors: ['Config must be a non-null object'] };
  }

  const cfg = config as Record<string, unknown>;

  // Provider
  const validProviders: LLMProvider[] = ['anthropic', 'openai', 'custom'];
  if (!cfg.provider || !validProviders.includes(cfg.provider as LLMProvider)) {
    errors.push(`provider must be one of: ${validProviders.join(', ')}`);
  }

  // Model
  if (typeof cfg.model !== 'string' || cfg.model.trim().length === 0) {
    errors.push('model must be a non-empty string');
  }

  // API key — check config value or environment variable
  if (!cfg.apiKey || typeof cfg.apiKey !== 'string') {
    const provider = cfg.provider as string;
    const envVar = provider === 'anthropic'
      ? 'ANTHROPIC_API_KEY'
      : provider === 'openai'
        ? 'OPENAI_API_KEY'
        : undefined;

    if (!envVar || !process.env[envVar]) {
      errors.push(
        `apiKey is required (or set ${envVar ?? 'the appropriate env var'})`,
      );
    }
  }

  // maxTokens
  if (cfg.maxTokens !== undefined) {
    if (typeof cfg.maxTokens !== 'number' || cfg.maxTokens <= 0) {
      errors.push('maxTokens must be a positive number');
    }
  }

  // temperature
  if (cfg.temperature !== undefined) {
    if (typeof cfg.temperature !== 'number' || cfg.temperature < 0 || cfg.temperature > 2) {
      errors.push('temperature must be a number between 0 and 2');
    }
  }

  // custom provider requires baseUrl
  if (cfg.provider === 'custom' && (!cfg.baseUrl || typeof cfg.baseUrl !== 'string')) {
    errors.push('baseUrl is required for custom provider');
  }

  return { valid: errors.length === 0, errors };
}

// ─── Adapter ─────────────────────────────────────────────────────────────────

export class LLMRawAdapter extends BaseAdapter {
  name = 'llm-raw';
  version = '1.0.0';

  declareResources(): DeclaredResources {
    return {
      tools: [],
      network: true,
      token_budget_per_sample: this.config.maxTokens ?? DEFAULT_MAX_TOKENS,
      model: this.config.model,
    };
  }

  /** Accumulated token usage across all calls. */
  private tokenUsage: TokenUsage = {
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
  };

  /** Injectable LLM call function — allows test mocking. */
  private llmCallFn: LLMCallFn | undefined;

  protected fieldMappings: FieldMappings = LLM_FIELD_MAPPINGS;

  constructor(
    private config: LLMConfig,
    llmCallFn?: LLMCallFn,
  ) {
    super();
    this.llmCallFn = llmCallFn;
  }

  /**
   * Validate configuration on setup.
   * Throws if the config is invalid.
   */
  async setup(): Promise<void> {
    const result = validateLLMConfig(this.config);
    if (!result.valid) {
      throw new Error(
        `Invalid LLM config: ${result.errors.join('; ')}`,
      );
    }
  }

  /**
   * Execute LLM analysis on a corpus sample.
   *
   * Builds a prompt, calls the LLM, and parses the response into
   * a raw output object suitable for normalization.
   */
  async runTool(sample: AdapterSample): Promise<RawToolOutput> {
    const userPrompt = buildPrompt(sample);
    const systemPrompt = this.config.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;

    let content: string;

    try {
      if (this.llmCallFn) {
        const response = await this.llmCallFn(userPrompt, systemPrompt, this.config);
        content = response.content;
        if (response.usage) {
          this.accumulateUsage(response.usage);
        }
      } else {
        content = await this.callLLMAPI(userPrompt, systemPrompt);
      }
    } catch (error) {
      // A failed call is not "no findings": the runner must see the failure.
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`LLM call failed: ${message}`);
    }

    // Nor is an answer with no findings JSON in it: only an explicit list,
    // empty or not, says what the model found.
    const json = extractJsonFromResponse(content);
    const answered = Array.isArray(json)
      || (json !== null && typeof json === 'object' && Array.isArray((json as { findings?: unknown }).findings));
    if (!answered) {
      throw new Error('LLM answer held no "findings" JSON');
    }

    const parsed = parseLLMResponse(content);

    return {
      tool: 'llm-raw',
      raw: parsed,
      format: 'custom',
    };
  }

  /**
   * Override normalize to apply domain from the sample when the LLM
   * does not include it (which is typical for raw LLM responses).
   */
  protected normalize(output: RawToolOutput): Finding[] {
    const mappings: FieldMappings = {
      ...this.fieldMappings,
      defaultDomain: 'security' as Domain,
    };
    return normalizeGenericJson(output.raw, mappings);
  }

  /** Get accumulated token usage for cost-efficiency metrics. */
  /** Usage for the runner: tokens, and cost when `config.pricing` is set. */
  getUsage(): AdapterUsage {
    const { prompt_tokens, completion_tokens, total_tokens } = this.tokenUsage;
    const pricing = this.config.pricing;
    const cost_usd = pricing
      ? (prompt_tokens * pricing.input_per_mtok_usd + completion_tokens * pricing.output_per_mtok_usd) / 1_000_000
      : null;
    return { total_tokens, prompt_tokens, completion_tokens, cost_usd };
  }

  getTokenUsage(): TokenUsage {
    return { ...this.tokenUsage };
  }

  /** Reset accumulated token usage counters. */
  resetTokenUsage(): void {
    this.tokenUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  }

  /** Accumulate token usage from an API response. */
  private accumulateUsage(usage: TokenUsage): void {
    this.tokenUsage.prompt_tokens += usage.prompt_tokens;
    this.tokenUsage.completion_tokens += usage.completion_tokens;
    this.tokenUsage.total_tokens += usage.total_tokens;
  }

  /**
   * Call the LLM API.
   *
   * This is a placeholder for actual HTTP calls. In a real implementation,
   * this would use fetch() to call the Anthropic Messages API, OpenAI
   * Chat Completions API, or a custom endpoint.
   */
  private async callLLMAPI(
    _userPrompt: string,
    _systemPrompt: string,
  ): Promise<string> {
    // Resolve API key
    const apiKey = this.config.apiKey ?? this.resolveApiKey();
    if (!apiKey) {
      throw new Error('No API key available');
    }

    // Placeholder: real implementation would use fetch() here
    // with provider-specific request formatting
    throw new Error(
      `Direct LLM API calls not yet implemented for provider "${this.config.provider}". ` +
      'Inject an llmCallFn via the constructor for now.',
    );
  }

  /** Resolve API key from environment variables based on provider. */
  private resolveApiKey(): string | undefined {
    switch (this.config.provider) {
      case 'anthropic':
        return process.env.ANTHROPIC_API_KEY;
      case 'openai':
        return process.env.OPENAI_API_KEY;
      default:
        return undefined;
    }
  }
}
