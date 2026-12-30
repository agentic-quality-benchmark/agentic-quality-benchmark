/**
 * Types shared by the CLI entry point and its command modules.
 */

export interface ParsedArgs {
  source?: string;
  cache?: string;
  /** File holding the held-out key */
  key?: string;
  /** held-out-select: size of each kind of sample as a fraction of the public corpus's */
  share?: number;
  /** held-out-select: plain samples already held out, which the choice adds to */
  keep?: string;
  runs?: number;
  sample?: number;
  concurrency?: number;
  timeout?: number;
  retries?: number;
  command: string | undefined;
  adapter?: string;
  corpus?: string;
  output?: string;
  format: string;
  help: boolean;
  version: boolean;
  input?: string;
  against?: string;
  allowUnequal?: boolean;
  /** Run the adapter inside the harness process instead of a child process */
  inProcess?: boolean;
  domain?: string;
  limit?: number;
}

export class CliError extends Error {
  constructor(
    message: string,
    public readonly exitCode: number,
  ) {
    super(message);
    this.name = 'CliError';
  }
}

/**
 * Why a sample failed, as one of a few fixed words. The message itself can
 * quote a tool's output, so a held-out run reports only the kind.
 */
export function failureKind(message: string): 'timeout' | 'unreadable reply' | 'tool error' {
  if (/timed out|timeout|ETIMEDOUT/i.test(message)) return 'timeout';
  if (/did not return JSON|not valid JSON|not the JSON|no "findings"|no valid "verdict"|no "vulnerabilities"|parse|malformed|unexpected token/i.test(message)) {
    return 'unreadable reply';
  }
  return 'tool error';
}

/**
 * A failure message fit for a results file that is published: absolute paths
 * are cut to their last part, so the machine's user name and temporary
 * directories do not appear, and the text is cut to 300 characters.
 */
export function publicError(message: string): string {
  return message
    .replace(/(?<![\w/:.\\-])(?:[A-Za-z]:)?(?:[\\/][\w.@+~-]+){2,}/g, (p) => `<path>/${p.split(/[\\/]/).pop()}`)
    .slice(0, 300);
}

/** How many samples failed for each kind of reason. */
export function failuresByKind(errors: ReadonlyArray<{ error: string }>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of errors) out[failureKind(e.error)] = (out[failureKind(e.error)] ?? 0) + 1;
  return out;
}
