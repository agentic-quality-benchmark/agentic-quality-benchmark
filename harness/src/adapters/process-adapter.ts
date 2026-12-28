/**
 * Run an adapter in its own process.
 *
 * An adapter is somebody else's code. Run inside the harness, one that throws
 * outside a promise, calls `process.exit()`, never yields, or runs out of
 * memory ends the whole run and loses every result so far; and the harness's
 * time limit cannot stop a call, only stop waiting for it.
 *
 * `startProcessAdapter` forks a child (process-host.ts), loads the adapter
 * there, and returns an object with the same interface whose calls go to the
 * child. If the child dies, the calls it was serving fail as errors of those
 * samples and the next call gets a new child; `ready()` starts that child before
 * the next sample's clock runs. A call over its time limit has
 * its child killed.
 *
 * One child serves one call at a time. With a concurrency of N the runner
 * makes N calls at once, so up to N children run. An adapter that keeps
 * memory between samples keeps it per child: run such a tool with
 * `--concurrency 1`.
 *
 * This is isolation from faults, not from cheating: the child is an ordinary
 * process of the same user and can read any file the harness can, the corpus
 * with its ground truth included.
 */

import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type {
  AdapterSample, AdapterUsage, AQBToolAdapter, DeclaredResources, Finding, Receipt, ReceiptAnswer,
} from '../types.js';
import type { HostDescription, HostReply, HostRequest } from './process-host.js';

export interface ProcessAdapterOptions {
  /** Kill the child serving a call that takes longer than this (ms). Default: no limit. */
  callTimeoutMs?: number;
  /** Time allowed for a child to start and load the adapter (ms, default 60000) */
  startTimeoutMs?: number;
  /** Replace the host script. For tests. */
  hostPath?: string;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

class Child {
  readonly proc: ChildProcess;
  busy = false;
  dead = false;
  usage: AdapterUsage | undefined;
  /** Called with the adapter's version and resources as each reply reports them */
  onState: (version: string | undefined, resources: unknown) => void = () => {};
  private nextId = 1;
  private pending = new Map<number, Pending>();

  constructor(hostPath: string, execArgv: string[]) {
    // The adapter's stdout goes to our stderr: stdout is where results are printed
    this.proc = fork(hostPath, [], { execArgv, stdio: ['ignore', 'pipe', 'inherit', 'ipc'] });
    this.proc.stdout?.on('data', (chunk: Buffer) => process.stderr.write(chunk));
    // An idle child must not keep the harness alive; a call in flight does (see call())
    this.proc.unref();
    (this.proc.stdout as { unref?: () => void } | null)?.unref?.();
    this.proc.channel?.unref();
    this.proc.on('message', (reply: HostReply) => {
      const waiting = this.pending.get(reply.id);
      if (!waiting) return;
      this.settle(reply.id);
      clearTimeout(waiting.timer);
      if (reply.usage && typeof reply.usage === 'object') this.usage = reply.usage as AdapterUsage;
      this.onState(reply.version, reply.resources);
      if (reply.ok) {
        waiting.resolve(reply.result);
      } else {
        const error = new Error(reply.error ?? 'adapter failed') as Error & { transient?: boolean };
        if (typeof reply.transient === 'boolean') error.transient = reply.transient;
        waiting.reject(error);
      }
    });
    const gone = (why: string) => {
      this.dead = true;
      for (const waiting of this.pending.values()) {
        clearTimeout(waiting.timer);
        waiting.reject(new Error(why));
      }
      this.pending.clear();
    };
    this.proc.on('exit', (code, signal) => gone(`adapter process ended (${signal ? `signal ${signal}` : `exit code ${code}`})`));
    this.proc.on('error', (err) => gone(`adapter process failed: ${err.message}`));
  }

  private settle(id: number): void {
    this.pending.delete(id);
    if (this.pending.size === 0) this.proc.channel?.unref();
  }

  call(op: HostRequest['op'], arg: unknown, timeoutMs?: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.dead || !this.proc.connected) {
        reject(new Error('adapter process is not running'));
        return;
      }
      const id = this.nextId++;
      const waiting: Pending = { resolve, reject };
      if (timeoutMs !== undefined && timeoutMs > 0) {
        waiting.timer = setTimeout(() => {
          this.settle(id);
          this.kill();
          reject(new Error(`Timed out after ${timeoutMs}ms (adapter process killed)`));
        }, timeoutMs);
      }
      this.pending.set(id, waiting);
      this.proc.channel?.ref();
      this.proc.send({ id, op, arg } satisfies HostRequest, (err) => {
        if (!err) return;
        this.settle(id);
        clearTimeout(waiting.timer);
        reject(new Error(`could not reach the adapter process: ${err.message}`));
      });
    });
  }

  kill(): void {
    this.dead = true;
    this.proc.kill('SIGKILL');
  }
}

/** The host script beside this file, and the node flags needed to run it. */
function hostLaunch(custom?: string): { hostPath: string; execArgv: string[] } {
  const compiled = fileURLToPath(new URL('./process-host.js', import.meta.url));
  const hostPath = custom ?? (fs.existsSync(compiled) ? compiled : compiled.replace(/\.js$/, '.ts'));
  const execArgv = [...process.execArgv];
  // Running from TypeScript sources: the child needs the same loader
  if (hostPath.endsWith('.ts') && !execArgv.some((arg) => arg.includes('tsx'))) {
    const tsx = createRequire(import.meta.url).resolve('tsx');
    execArgv.push('--import', pathToFileURL(tsx).href);
  }
  return { hostPath, execArgv };
}

function addUsage(total: AdapterUsage | undefined, part: AdapterUsage | undefined): AdapterUsage | undefined {
  if (!part) return total;
  if (!total) return { ...part, served_models: part.served_models ? [...part.served_models] : undefined };
  const models = new Set([...(total.served_models ?? []), ...(part.served_models ?? [])]);
  return {
    total_tokens: total.total_tokens + part.total_tokens,
    ...(total.prompt_tokens !== undefined && part.prompt_tokens !== undefined
      ? { prompt_tokens: total.prompt_tokens + part.prompt_tokens } : {}),
    ...(total.completion_tokens !== undefined && part.completion_tokens !== undefined
      ? { completion_tokens: total.completion_tokens + part.completion_tokens } : {}),
    cost_usd: total.cost_usd === null || part.cost_usd === null ? null : total.cost_usd + part.cost_usd,
    ...(models.size > 0 ? { served_models: [...models].sort() } : {}),
  };
}

/**
 * Start `spec` (a built-in adapter name or a module path, as `--adapter`
 * takes it) in a child process and return an adapter that forwards to it.
 */
export async function startProcessAdapter(spec: string, options: ProcessAdapterOptions = {}): Promise<AQBToolAdapter> {
  const { hostPath, execArgv } = hostLaunch(options.hostPath);
  const children: Child[] = [];
  /** Usage of children that have ended */
  let retired: AdapterUsage | undefined;
  let isSetUp = false;
  let restarts = 0;

  let resources: unknown = null;
  /** Set once the first child has described the adapter */
  const proxy: { adapter?: AQBToolAdapter } = {};

  const spawn = async (): Promise<{ child: Child; description: HostDescription }> => {
    const child = new Child(hostPath, execArgv);
    child.onState = (version, declared) => {
      if (proxy.adapter && typeof version === 'string') proxy.adapter.version = version;
      if (declared) resources = declared;
    };
    child.busy = true;
    children.push(child);
    child.proc.on('exit', () => {
      retired = addUsage(retired, child.usage);
      const at = children.indexOf(child);
      if (at >= 0) children.splice(at, 1);
    });
    try {
      const description = (await child.call('load', spec, options.startTimeoutMs ?? 60_000)) as HostDescription;
      if (isSetUp && description.has.setup) await child.call('setup', undefined, options.startTimeoutMs ?? 60_000);
      return { child, description };
    } catch (err) {
      child.kill();
      throw err;
    }
  };

  // The first child tells us what the adapter is; a spec that cannot load fails here
  const first = await spawn();
  first.child.busy = false;
  const description = first.description;

  /** Run one call on a child that is serving nothing else. */
  const dispatch = async (op: HostRequest['op'], arg: unknown): Promise<unknown> => {
    let child = children.find((c) => !c.busy && !c.dead);
    if (!child) {
      if (children.length === 0 && !starting) restarts++;
      child = (await spawn()).child;
    }
    child.busy = true;
    try {
      return await child.call(op, arg, options.callTimeoutMs);
    } finally {
      child.busy = false;
    }
  };

  /** Start a child now if none is free, so the next call does not wait for one. */
  let starting: Promise<void> | undefined;
  const ready = (): Promise<void> => {
    if (children.some((c) => !c.busy && !c.dead)) return Promise.resolve();
    if (!starting) {
      if (children.length === 0) restarts++;
      starting = spawn()
        .then(({ child }) => { child.busy = false; })
        .finally(() => { starting = undefined; });
    }
    return starting;
  };

  const everyChild = async (op: HostRequest['op']): Promise<void> => {
    await Promise.all(children.filter((c) => !c.dead).map((c) => c.call(op, undefined, options.startTimeoutMs ?? 60_000)));
  };

  resources = description.resources;
  const adapter: AQBToolAdapter & { isolation: 'child-process'; restarts: () => number } = {
    name: description.name,
    version: description.version,
    isolation: 'child-process',
    restarts: () => restarts,
    ready,
    analyze: (sample: AdapterSample) => dispatch('analyze', sample) as Promise<Finding[]>,
    async setup() {
      isSetUp = true;
      if (description.has.setup) await everyChild('setup');
    },
    async teardown() {
      try {
        if (description.has.teardown) await everyChild('teardown');
      } finally {
        isSetUp = false;
        for (const child of [...children]) {
          retired = addUsage(retired, child.usage);
          child.usage = undefined;
          if (child.proc.connected) child.proc.disconnect();
          child.kill();
        }
      }
    },
  };
  proxy.adapter = adapter;
  if (description.resources) adapter.declareResources = () => resources as DeclaredResources;
  if (description.has.verifyClaim) {
    adapter.verifyClaim = (receipt: Receipt) => dispatch('verifyClaim', receipt) as Promise<ReceiptAnswer>;
  }
  if (description.has.resetMemory) adapter.resetMemory = () => everyChild('resetMemory');
  if (description.has.getUsage) {
    adapter.getUsage = () =>
      children.reduce((sum, child) => addUsage(sum, child.usage), retired) ?? { total_tokens: 0, cost_usd: null };
  }
  return adapter;
}
