/**
 * Agentic QE (AQE) adapter: the `aqe` command-line tool's security scan.
 *
 * Each sample's files are written to an empty directory and scanned with
 * `aqe security --sast --format json`. That scan is AQE's built-in pattern
 * rules. It uses no model, so a run costs nothing and repeats exactly. If
 * Semgrep is installed, AQE adds its results; the adapter records which
 * engines ran.
 *
 * What this adapter does not cover, and says so instead of returning nothing:
 *   - Domains other than security. AQE has other capabilities (test
 *     generation, coverage, agents driven by a model); none of them is a
 *     command that reviews a file and reports defects at lines.
 *   - Files the scan did not analyse. The built-in rules read JavaScript and
 *     TypeScript only. A sample none of whose files was analysed is an error
 *     of that sample: "no findings" would score an unread file as a clean
 *     review.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { AdapterSample, AQBToolAdapter, DeclaredResources, Finding, Severity } from '../types.js';
import { FindingSchema } from '../schemas.js';

/** Run a command; resolve with its stdout and exit code whatever the code is. */
export type Exec = (command: string, args: string[], cwd: string, timeoutMs: number) => Promise<{ stdout: string; code: number }>;

export interface AqeOptions {
  /** Executable to run (default "aqe") */
  command?: string;
  /** Time limit of one scan in ms (default 120000) */
  callTimeoutMs?: number;
  /** Replace the process call. For tests. */
  exec?: Exec;
}

interface AqeVulnerability {
  severity?: string;
  type?: string;
  file?: string;
  line?: number;
  message?: string;
}

interface AqeScan {
  vulnerabilities?: AqeVulnerability[];
  status?: string;
  evidence?: {
    files?: Array<{ path?: string; status?: string; reason?: string }>;
    engines?: Array<{ id?: string; status?: string }>;
  };
}

const SEVERITIES = new Set<string>(['critical', 'high', 'medium', 'low', 'info']);

const defaultExec: Exec = (command, args, cwd, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(command, args, { cwd, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
      // `aqe security` exits 1 or 2 when it has findings; only a missing or killed process is a failure here
      if (error && typeof error.code !== 'number') {
        reject(new Error(`${command} failed: ${error.message.split('\n')[0]}`));
        return;
      }
      resolve({ stdout, code: error ? (error.code as number) : 0 });
    });
  });

/** Turn one scan result into findings. `root` is the directory the sample was written to. */
export function findingsFromScan(scan: AqeScan, root: string, sample: AdapterSample): Finding[] {
  const findings: Finding[] = [];
  for (const [i, v] of (scan.vulnerabilities ?? []).entries()) {
    if (!v || typeof v.file !== 'string' || typeof v.line !== 'number' || v.line < 1) continue;
    const cwe = /\bCWE-\d+\b/.exec(v.message ?? '')?.[0];
    const candidate = {
      id: `aqe-${i + 1}`,
      domain: sample.domain,
      category: cwe ?? v.type ?? 'unknown',
      severity: (SEVERITIES.has(v.severity ?? '') ? v.severity : 'medium') as Severity,
      // The scan gives no confidence; 0.5 says so
      confidence: 0.5,
      location: { file: path.relative(root, v.file).split(path.sep).join('/'), line_start: v.line, line_end: v.line },
      description: v.message ?? v.type ?? 'reported by aqe',
      ...(v.type ? { metadata: { rule: v.type } } : {}),
    };
    const parsed = FindingSchema.safeParse(candidate);
    if (parsed.success) findings.push(parsed.data as Finding);
  }
  return findings;
}

export class AQEAdapter implements AQBToolAdapter {
  readonly name = 'aqe';
  /** The installed `aqe` version, read in setup() */
  version = 'unknown';

  private readonly exec: Exec;
  private workDir: string | undefined;
  private engines = new Set<string>();
  private scans = 0;

  constructor(private readonly options: AqeOptions = {}) {
    this.exec = options.exec ?? defaultExec;
  }

  private get command(): string {
    return this.options.command ?? 'aqe';
  }

  /** No model and no network: the scan is local pattern matching. */
  declareResources(): DeclaredResources {
    return { tools: ['aqe security --sast', ...[...this.engines].sort().map((e) => `engine:${e}`)], network: false, call_timeout_ms: this.options.callTimeoutMs ?? 120_000 };
  }

  async setup(): Promise<void> {
    this.workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aqb-aqe-')));
    const { stdout, code } = await this.exec(this.command, ['--version'], this.workDir, 30_000);
    const version = stdout.trim().split('\n').pop()?.trim() ?? '';
    if (code !== 0 || !/^\d+\.\d+/.test(version)) throw new Error(`${this.command} --version did not report a version`);
    this.version = version;
  }

  async teardown(): Promise<void> {
    if (this.workDir) fs.rmSync(this.workDir, { recursive: true, force: true });
    this.workDir = undefined;
  }

  async analyze(sample: AdapterSample): Promise<Finding[]> {
    if (sample.domain !== 'security') {
      throw Object.assign(new Error(`aqe security scan does not review the ${sample.domain} domain`), { transient: false });
    }
    if (!this.workDir) await this.setup();
    const root = fs.mkdtempSync(path.join(this.workDir!, 's-'));
    try {
      for (const file of sample.files) {
        const target = path.resolve(root, file.path);
        if (!target.startsWith(root + path.sep)) throw new Error(`sample file path leaves the sample: ${file.path}`);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, file.content);
      }
      const { stdout, code } = await this.exec(
        this.command, ['security', '--sast', '--target', root, '--format', 'json'], root, this.options.callTimeoutMs ?? 120_000,
      );
      let scan: AqeScan;
      try {
        scan = JSON.parse(stdout.slice(stdout.indexOf('{'))) as AqeScan;
      } catch {
        throw new Error(`${this.command} did not return JSON (exit code ${code})`);
      }
      if (!Array.isArray(scan.vulnerabilities)) throw new Error(`${this.command} returned no "vulnerabilities" list`);
      const files = scan.evidence?.files ?? [];
      const analysed = files.filter((f) => f.status === 'analyzed');
      if (analysed.length === 0) {
        const reason = files.find((f) => f.reason)?.reason ?? 'no file was analysed';
        throw Object.assign(new Error(`aqe did not analyse this sample: ${reason}`), { transient: false });
      }
      for (const engine of scan.evidence?.engines ?? []) {
        if (engine.id && engine.status === 'completed') this.engines.add(engine.id);
      }
      this.scans++;
      return findingsFromScan(scan, root, sample);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  /** The scan uses no model: zero tokens, zero cost. */
  getUsage() {
    return { total_tokens: 0, cost_usd: this.scans > 0 ? 0 : null };
  }
}
