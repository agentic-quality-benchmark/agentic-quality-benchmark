/**
 * Types shared by the CLI entry point and its command modules.
 */

export interface ParsedArgs {
  source?: string;
  cache?: string;
  /** File holding the held-out key */
  key?: string;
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
