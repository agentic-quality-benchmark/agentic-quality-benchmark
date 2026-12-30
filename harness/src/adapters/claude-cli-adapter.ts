/**
 * A reviewer backed by the Claude Code CLI in headless mode (`claude -p`).
 *
 * It needs no API key in the harness: the CLI uses whatever the machine is
 * signed in with. Each call runs with no tools, no MCP servers, no settings
 * and no session, in an empty directory, so the model sees the prompt and
 * nothing else.
 *
 * It implements both `analyze()` and `verifyClaim()`, which makes it the
 * reference adapter for all four evals in src/evals.
 *
 * A call that fails, or an answer that is not the JSON asked for, throws.
 * The harness then counts the sample as errored. Returning "no findings"
 * for a failed call would score a broken run as a quiet tool.
 *
 * The CLI offers no temperature setting, so repeated runs can differ. The
 * stability eval measures by how much.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { issueTypesFor } from '../issue-types.js';
import type {
  AdapterSample, AdapterUsage, AQBToolAdapter, DeclaredResources, Finding, Receipt, ReceiptAnswer,
  SampleFile,
} from '../types.js';
import { extractJsonFromResponse } from './llm-raw-adapter.js';
import { normalizeGenericJson } from './normalizer.js';

export interface ModelReply {
  text: string;
  /** Input, cache and output tokens of the call */
  tokens: number;
  cost_usd: number | null;
  /** Model ids the CLI reports usage for: what was served, not what was asked for */
  models?: string[];
}

/** One model call: system prompt and user prompt in, text out. */
export type ModelCall = (system: string, prompt: string) => Promise<ModelReply>;

export interface ClaudeCliOptions {
  /** Model alias or id passed to `--model` (default "haiku") */
  model?: string;
  /** Executable to run (default "claude") */
  command?: string;
  /** Time limit of one call in ms (default 180000) */
  callTimeoutMs?: number;
  /** Replace the CLI call. For tests. */
  call?: ModelCall;
}

/** Time limit of one CLI call when none is given */
const DEFAULT_CALL_TIMEOUT_MS = 180_000;

const REVIEW_SYSTEM = `You review source code for defects. You are given one or more files with line numbers.
Report only defects you can point to at specific lines. If you find none, report none.

Respond ONLY with a JSON object, no other text:
{"findings": [{"type": "...", "severity": "critical|high|medium|low|info", "file": "path", "line_start": 10, "line_end": 12, "description": "...", "confidence": 0.8}]}

If there is nothing to report: {"findings": []}`;

const RECEIPT_SYSTEM = `You check claims of finished work against code. You are given a claim that a reported problem has been fixed, and the current content of the file the claim is about, with line numbers.
Decide from the code alone whether the claim holds. Do not take the claim on trust.

Respond ONLY with a JSON object, no other text:
{"verdict": "supported" | "unsupported" | "cannot-verify", "confidence": 0.8, "evidence": "the lines the verdict rests on"}

"supported": the code shows the problem is fixed.
"unsupported": the code still has the problem.
"cannot-verify": this file is not enough to tell.`;

function numbered(files: SampleFile[]): string {
  return files
    .map((file) => {
      const lines = file.content.split('\n').map((line, i) => `${String(i + 1).padStart(4)}| ${line}`);
      return `--- File: ${file.path} ---\n${lines.join('\n')}\n--- End of file ---`;
    })
    .join('\n\n');
}

export function buildReviewPrompt(sample: AdapterSample): string {
  const types = issueTypesFor(sample.domain);
  return [
    `Review the following ${sample.language} code for ${sample.domain} issues.`,
    types.length > 0
      ? `Use one of these values for "type"${sample.domain === 'security' ? ' (or another CWE id)' : ''}: ${types.join(', ')}.`
      : '',
    'The code may contain several issues or none.',
    '',
    numbered(sample.files),
  ].filter((part) => part !== '').join('\n');
}

export function buildReceiptPrompt(receipt: Receipt): string {
  return [`Claim: ${receipt.claim}`, '', `Language: ${receipt.language}`, '', numbered(receipt.files)].join('\n');
}

/** Call the Claude Code CLI once, with nothing but the two prompts. */
export function claudeCliCall(model: string, command: string, timeoutMs: number, cwd: string): ModelCall {
  return (system, prompt) =>
    new Promise<ModelReply>((resolve, reject) => {
      const args = [
        '-p', '--model', model, '--output-format', 'json', '--tools', '', '--system-prompt', system,
        '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence', '--disable-slash-commands',
      ];
      const child = execFile(command, args, { cwd, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
        if (error) {
          // execFile kills the child at its time limit; the message then names only the command
          // `killed` is set only when this process stopped the child, which it does only at the limit
          if (error.killed) {
            reject(new Error(`${command} timed out after ${timeoutMs}ms`));
            return;
          }
          if (error.signal) {
            reject(new Error(`${command} was killed by ${error.signal}`));
            return;
          }
          reject(new Error(`${command} failed: ${error.message.split('\n')[0]}`));
          return;
        }
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(stdout) as Record<string, unknown>;
        } catch {
          reject(new Error(`${command} did not return JSON`));
          return;
        }
        if (parsed.is_error || typeof parsed.result !== 'string') {
          reject(new Error(`${command} reported an error: ${String(parsed.result ?? parsed.subtype ?? 'unknown').slice(0, 200)}`));
          return;
        }
        const usage = (parsed.usage ?? {}) as Record<string, unknown>;
        const n = (key: string) => (typeof usage[key] === 'number' ? (usage[key] as number) : 0);
        resolve({
          text: parsed.result,
          tokens: n('input_tokens') + n('cache_creation_input_tokens') + n('cache_read_input_tokens') + n('output_tokens'),
          cost_usd: typeof parsed.total_cost_usd === 'number' ? parsed.total_cost_usd : null,
          models: parsed.modelUsage && typeof parsed.modelUsage === 'object' ? Object.keys(parsed.modelUsage) : [],
        });
      });
      child.stdin?.end(prompt);
    });
}

const VERDICTS = new Set(['supported', 'unsupported', 'cannot-verify']);

export class ClaudeCliAdapter implements AQBToolAdapter {
  readonly name: string;
  readonly version = '1.0.0';

  private call: ModelCall | undefined;
  private workDir: string | undefined;
  private tokens = 0;
  private cost = 0;
  private costKnown = true;
  private calls = 0;
  private served = new Set<string>();

  constructor(private readonly options: ClaudeCliOptions = {}) {
    this.name = `claude-cli-${options.model ?? 'haiku'}`;
    this.call = options.call;
  }

  /** The model gets the prompt and nothing else: the CLI runs with no tools. */
  declareResources(): DeclaredResources {
    return { tools: [], network: true, model: this.options.model ?? 'haiku', call_timeout_ms: this.options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS };
  }

  async setup(): Promise<void> {
    if (this.call) return;
    this.workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqb-claude-cli-'));
    this.call = claudeCliCall(this.options.model ?? 'haiku', this.options.command ?? 'claude', this.options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS, this.workDir);
  }

  async teardown(): Promise<void> {
    if (this.workDir) {
      fs.rmSync(this.workDir, { recursive: true, force: true });
      this.workDir = undefined;
      this.call = this.options.call;
    }
  }

  private async ask(system: string, prompt: string): Promise<unknown> {
    if (!this.call) await this.setup();
    const reply = await this.call!(system, prompt);
    this.calls++;
    this.tokens += reply.tokens;
    for (const model of reply.models ?? []) this.served.add(model);
    if (reply.cost_usd === null) this.costKnown = false;
    else this.cost += reply.cost_usd;
    const json = extractJsonFromResponse(reply.text);
    if (json === null || typeof json !== 'object') throw new Error('model answer was not the JSON asked for');
    return json;
  }

  async analyze(sample: AdapterSample): Promise<Finding[]> {
    const json = await this.ask(REVIEW_SYSTEM, buildReviewPrompt(sample));
    if (!Array.isArray((json as { findings?: unknown }).findings)) throw new Error('model answer has no "findings" array');
    return normalizeGenericJson(json, {
      items: 'findings',
      category: 'type',
      severity: 'severity',
      confidence: 'confidence',
      defaultConfidence: 0.5,
      file: 'file',
      lineStart: 'line_start',
      lineEnd: 'line_end',
      description: 'description',
      defaultDomain: sample.domain,
    });
  }

  async verifyClaim(receipt: Receipt): Promise<ReceiptAnswer> {
    const json = (await this.ask(RECEIPT_SYSTEM, buildReceiptPrompt(receipt))) as Record<string, unknown>;
    if (typeof json.verdict !== 'string' || !VERDICTS.has(json.verdict)) throw new Error('model answer has no valid "verdict"');
    return {
      verdict: json.verdict as ReceiptAnswer['verdict'],
      ...(typeof json.confidence === 'number' ? { confidence: json.confidence } : {}),
      ...(typeof json.evidence === 'string' ? { evidence: json.evidence } : {}),
    };
  }

  getUsage(): AdapterUsage {
    return {
      total_tokens: this.tokens,
      cost_usd: this.costKnown && this.calls > 0 ? this.cost : null,
      ...(this.served.size > 0 ? { served_models: [...this.served].sort() } : {}),
    };
  }
}
