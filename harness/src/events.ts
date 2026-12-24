/**
 * AQB Runner Event System
 *
 * Typed event emitter for runner lifecycle events. Provides strongly-typed
 * emit/on overloads for each event in the evaluation pipeline.
 *
 * Per ADR-003: event-driven lifecycle model for progress reporting,
 * logging, and error tracking.
 */

import { EventEmitter } from 'node:events';

// ─── Event Names ─────────────────────────────────────────────────────────────

export type RunnerEvent =
  | 'run:start'
  | 'run:complete'
  | 'run:error'
  | 'sample:start'
  | 'sample:complete'
  | 'sample:error'
  | 'sample:timeout'
  | 'adapter:setup'
  | 'adapter:teardown'
  | 'match:complete';

// ─── Event Payloads ──────────────────────────────────────────────────────────

export interface RunStartEvent {
  adapter: string;
  total_samples: number;
  concurrency: number;
  timestamp: string;
}

export interface RunCompleteEvent {
  adapter: string;
  samples_processed: number;
  samples_failed: number;
  duration_ms: number;
  timestamp: string;
}

export interface RunErrorEvent {
  adapter: string;
  error: string;
  timestamp: string;
}

export interface SampleStartEvent {
  sample_id: string;
  domain: string;
  index: number;
  timestamp: string;
}

export interface SampleCompleteEvent {
  sample_id: string;
  domain: string;
  findings_count: number;
  tp_count: number;
  fp_count: number;
  fn_count: number;
  latency_ms: number;
  timestamp: string;
}

export interface SampleErrorEvent {
  sample_id: string;
  error: string;
  timestamp: string;
}

export interface MatchCompleteEvent {
  sample_id: string;
  tp_count: number;
  fp_count: number;
  fn_count: number;
  timestamp: string;
}

export interface AdapterLifecycleEvent {
  adapter: string;
  timestamp: string;
}

// ─── Typed Event Emitter ─────────────────────────────────────────────────────

/**
 * Strongly-typed event emitter for runner lifecycle events.
 *
 * Provides typed overloads for emit() and on() so consumers get
 * compile-time checking of event names and payload shapes.
 */
export class RunnerEventEmitter extends EventEmitter {
  // ── Typed emit overloads ─────────────────────────────────────────────────

  emit(event: 'run:start', data: RunStartEvent): boolean;
  emit(event: 'run:complete', data: RunCompleteEvent): boolean;
  emit(event: 'run:error', data: RunErrorEvent): boolean;
  emit(event: 'sample:start', data: SampleStartEvent): boolean;
  emit(event: 'sample:complete', data: SampleCompleteEvent): boolean;
  emit(event: 'sample:error', data: SampleErrorEvent): boolean;
  emit(event: 'sample:timeout', data: SampleErrorEvent): boolean;
  emit(event: 'match:complete', data: MatchCompleteEvent): boolean;
  emit(event: 'adapter:setup', data: AdapterLifecycleEvent): boolean;
  emit(event: 'adapter:teardown', data: AdapterLifecycleEvent): boolean;
  emit(event: string, ...args: unknown[]): boolean {
    return super.emit(event, ...args);
  }

  // ── Typed on overloads ───────────────────────────────────────────────────

  on(event: 'run:start', listener: (data: RunStartEvent) => void): this;
  on(event: 'run:complete', listener: (data: RunCompleteEvent) => void): this;
  on(event: 'run:error', listener: (data: RunErrorEvent) => void): this;
  on(event: 'sample:start', listener: (data: SampleStartEvent) => void): this;
  on(event: 'sample:complete', listener: (data: SampleCompleteEvent) => void): this;
  on(event: 'sample:error', listener: (data: SampleErrorEvent) => void): this;
  on(event: 'sample:timeout', listener: (data: SampleErrorEvent) => void): this;
  on(event: 'match:complete', listener: (data: MatchCompleteEvent) => void): this;
  on(event: 'adapter:setup', listener: (data: AdapterLifecycleEvent) => void): this;
  on(event: 'adapter:teardown', listener: (data: AdapterLifecycleEvent) => void): this;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, listener: (...args: any[]) => void): this {
    return super.on(event, listener);
  }

  // ── Typed once overloads ─────────────────────────────────────────────────

  once(event: 'run:start', listener: (data: RunStartEvent) => void): this;
  once(event: 'run:complete', listener: (data: RunCompleteEvent) => void): this;
  once(event: 'run:error', listener: (data: RunErrorEvent) => void): this;
  once(event: 'sample:start', listener: (data: SampleStartEvent) => void): this;
  once(event: 'sample:complete', listener: (data: SampleCompleteEvent) => void): this;
  once(event: 'sample:error', listener: (data: SampleErrorEvent) => void): this;
  once(event: 'sample:timeout', listener: (data: SampleErrorEvent) => void): this;
  once(event: 'match:complete', listener: (data: MatchCompleteEvent) => void): this;
  once(event: 'adapter:setup', listener: (data: AdapterLifecycleEvent) => void): this;
  once(event: 'adapter:teardown', listener: (data: AdapterLifecycleEvent) => void): this;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  once(event: string, listener: (...args: any[]) => void): this {
    return super.once(event, listener);
  }
}
