/**
 * Built-in adapters and adapter loading for the CLI.
 *
 * The registry starts empty. The CLI resolves `--adapter <value>` here:
 *   - a built-in name (eslint, semgrep, axe, aqe, claude-cli) is constructed and registered;
 *     `claude-cli:<model>` picks the model, e.g. claude-cli:sonnet;
 *   - a path to a module (./my-adapter.ts) is imported and registered;
 *   - a name that exists only as a stub is refused with the reason.
 *
 * Adapters that cannot produce findings on their own are deliberately not
 * listed as built-ins: a tool that silently returns nothing scores a perfect
 * fabrication rate and would be mistaken for a result.
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';

import type { AQBToolAdapter } from '../types.js';
import { registry as defaultRegistry } from './registry.js';
import type { AdapterRegistry } from './registry.js';
import { ESLintAdapter } from './eslint-adapter.js';
import { SemgrepAdapter } from './semgrep-adapter.js';
import { AxeAdapter } from './axe-adapter.js';
import { ClaudeCliAdapter } from './claude-cli-adapter.js';
import { BlindGuessAdapter } from './blind-adapter.js';
import { AQEAdapter } from './aqe-adapter.js';
import { startProcessAdapter } from './process-adapter.js';
import type { ProcessAdapterOptions } from './process-adapter.js';

export interface BuiltinAdapterInfo {
  description: string;
  create: () => AQBToolAdapter;
}

export const BUILTIN_ADAPTERS: Record<string, BuiltinAdapterInfo> = {
  blind: {
    description: 'Control: seeded random guesses that never read the code',
    create: () => new BlindGuessAdapter(),
  },
  eslint: {
    description: 'ESLint via npx (needs eslint installed)',
    create: () => new ESLintAdapter(),
  },
  semgrep: {
    description: 'Semgrep CLI (needs semgrep in PATH)',
    create: () => new SemgrepAdapter(),
  },
  axe: {
    description: 'Built-in static HTML accessibility checks (not axe-core)',
    create: () => new AxeAdapter(),
  },
  aqe: {
    description: 'Agentic QE security scan (needs `aqe` in PATH); security domain, JavaScript and TypeScript, no model',
    create: () => new AQEAdapter(),
  },
  'claude-cli': {
    description: 'A model through the Claude Code CLI (needs `claude` signed in); claude-cli:<model> picks the model',
    create: () => new ClaudeCliAdapter(),
  },
};

/** Names that exist in the source tree but cannot be run from the CLI, and why. */
export const UNAVAILABLE_ADAPTERS: Record<string, string> = {
  'llm-raw':
    'the llm-raw adapter needs an LLM call function; wrap it in a module and pass its path, ' +
    'e.g. --adapter ./my-llm-adapter.ts',
};

/** True when the --adapter value should be treated as a module path. */
export function looksLikePath(value: string): boolean {
  return (
    value.includes('/') ||
    value.includes(path.sep) ||
    /\.(ts|mts|js|mjs|cjs)$/.test(value)
  );
}

function isAdapter(value: unknown): value is AQBToolAdapter {
  if (value === null || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.name === 'string' &&
    typeof obj.version === 'string' &&
    typeof obj.analyze === 'function'
  );
}

function instantiate(candidate: unknown): AQBToolAdapter | null {
  if (isAdapter(candidate)) return candidate;
  if (typeof candidate === 'function') {
    try {
      const instance: unknown = new (candidate as new () => unknown)();
      if (isAdapter(instance)) return instance;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Import an adapter module. Accepts a default export or any named export that
 * is an adapter instance or a class with a zero-argument constructor.
 */
export async function loadAdapterFromPath(
  modulePath: string,
  cwd: string = process.cwd(),
): Promise<AQBToolAdapter> {
  const absolute = path.resolve(cwd, modulePath);
  let mod: Record<string, unknown>;
  try {
    mod = (await import(pathToFileURL(absolute).href)) as Record<string, unknown>;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Could not load adapter module "${modulePath}": ${message}`);
  }

  const candidates = [mod.default, ...Object.entries(mod).filter(([k]) => k !== 'default').map(([, v]) => v)];
  for (const candidate of candidates) {
    const adapter = instantiate(candidate);
    if (adapter) return adapter;
  }
  throw new Error(
    `Adapter module "${modulePath}" has no export with name, version and analyze(). ` +
    'Export an adapter instance or a class with a zero-argument constructor.',
  );
}

/**
 * Make sure the adapter named by `value` is in the registry and return the
 * name it is registered under. Throws with a reason when it cannot be.
 */
export async function resolveAdapter(
  value: string,
  reg: AdapterRegistry = defaultRegistry,
  /** Given: load the adapter in a child process and register a forwarder to it */
  isolate?: ProcessAdapterOptions,
): Promise<string> {
  if (reg.has(value)) return value;

  // A value that names nothing loadable goes on to the messages below without starting a process
  const loadable = looksLikePath(value) || /^claude-cli:[\w.-]+$/.test(value) || value in BUILTIN_ADAPTERS;
  if (isolate && loadable) {
    const adapter = await startProcessAdapter(value, isolate);
    if (reg.has(adapter.name)) await adapter.teardown?.();
    else reg.register(adapter);
    return adapter.name;
  }

  if (looksLikePath(value)) {
    const adapter = await loadAdapterFromPath(value);
    if (!reg.has(adapter.name)) reg.register(adapter);
    return adapter.name;
  }

  const model = /^claude-cli:([\w.-]+)$/.exec(value)?.[1];
  if (model) {
    const adapter = new ClaudeCliAdapter({ model });
    if (!reg.has(adapter.name)) reg.register(adapter);
    return adapter.name;
  }

  const builtin = BUILTIN_ADAPTERS[value];
  if (builtin) {
    // An adapter may register under a fuller name than its key (claude-cli-haiku)
    const adapter = builtin.create();
    if (!reg.has(adapter.name)) reg.register(adapter);
    return adapter.name;
  }

  const reason = UNAVAILABLE_ADAPTERS[value];
  if (reason) {
    throw new Error(`Adapter "${value}" is not available: ${reason}.`);
  }

  const available = [...new Set([...Object.keys(BUILTIN_ADAPTERS), ...reg.list()])].sort();
  throw new Error(
    `Adapter "${value}" not found. Available: ${available.join(', ')}, or a path to an adapter module.`,
  );
}
