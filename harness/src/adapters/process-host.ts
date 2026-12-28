/**
 * Child-process side of an isolated adapter (see process-adapter.ts).
 *
 * The harness forks this file, tells it which adapter to load, and then sends
 * one message per call. The adapter's code runs here, so a crash, a
 * `process.exit()` or a loop that never yields ends this process and not the
 * harness.
 *
 * Messages in:  { id, op, arg }
 * Messages out: { id, ok: true, result, usage } or { id, ok: false, error, transient, usage }
 */

import type { AQBToolAdapter } from '../types.js';
import { AdapterRegistry } from './registry.js';
import { resolveAdapter } from './builtin.js';

export interface HostRequest {
  id: number;
  op: 'load' | 'setup' | 'teardown' | 'analyze' | 'verifyClaim' | 'resetMemory';
  arg?: unknown;
}

export interface HostReply {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
  /** The adapter's own verdict on whether the error is worth a retry, when it gave one */
  transient?: boolean;
  usage?: unknown;
  /** The adapter's version and declared resources now: both can change in setup() or as it runs */
  version?: string;
  resources?: unknown;
}

/** What the harness learns about the adapter when the child has loaded it. */
export interface HostDescription {
  name: string;
  version: string;
  resources: unknown;
  has: { setup: boolean; teardown: boolean; verifyClaim: boolean; resetMemory: boolean; getUsage: boolean };
}

let adapter: AQBToolAdapter | undefined;

async function handle(request: HostRequest): Promise<unknown> {
  if (request.op === 'load') {
    const reg = new AdapterRegistry();
    adapter = reg.get(await resolveAdapter(String(request.arg), reg));
    if (!adapter) throw new Error(`adapter "${String(request.arg)}" did not load`);
    const description: HostDescription = {
      name: adapter.name,
      version: adapter.version,
      resources: adapter.declareResources?.() ?? null,
      has: {
        setup: typeof adapter.setup === 'function',
        teardown: typeof adapter.teardown === 'function',
        verifyClaim: typeof adapter.verifyClaim === 'function',
        resetMemory: typeof adapter.resetMemory === 'function',
        getUsage: typeof adapter.getUsage === 'function',
      },
    };
    return description;
  }
  if (!adapter) throw new Error('no adapter loaded');
  switch (request.op) {
    case 'setup': return adapter.setup?.();
    case 'teardown': return adapter.teardown?.();
    case 'resetMemory': return adapter.resetMemory?.();
    case 'analyze': return adapter.analyze(request.arg as Parameters<AQBToolAdapter['analyze']>[0]);
    case 'verifyClaim': {
      if (!adapter.verifyClaim) throw new Error('adapter has no verifyClaim()');
      return adapter.verifyClaim(request.arg as Parameters<NonNullable<AQBToolAdapter['verifyClaim']>>[0]);
    }
    default: throw new Error(`unknown op "${String(request.op)}"`);
  }
}

/** What the harness keeps up to date after every call. */
function state(): Pick<HostReply, 'usage' | 'version' | 'resources'> {
  try {
    return { usage: adapter?.getUsage?.(), version: adapter?.version, resources: adapter?.declareResources?.() ?? null };
  } catch {
    return {};
  }
}

if (typeof process.send === 'function') {
  process.on('message', (message: HostRequest) => {
    handle(message).then(
      (result) => process.send!({ id: message.id, ok: true, result: result ?? null, ...state() } satisfies HostReply),
      (err: unknown) => {
        const marked = (err as { transient?: unknown } | null)?.transient;
        process.send!({
          id: message.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          ...(typeof marked === 'boolean' ? { transient: marked } : {}),
          ...state(),
        } satisfies HostReply);
      },
    );
  });
  // The harness going away must not leave this process behind
  process.on('disconnect', () => process.exit(0));
}
