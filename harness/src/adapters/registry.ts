/**
 * Adapter Registry
 *
 * Central registry for AQBToolAdapter instances. Supports registration,
 * lookup, listing, and unregistration. Guards against double-registration
 * and validates adapter shape before accepting.
 *
 * Per ADR-004: Anti-Corruption Layer pattern with adapter registry for
 * dynamic discovery and configuration.
 */

import type { AQBToolAdapter } from '../types.js';

// ─── Validation ─────────────────────────────────────────────────────────────

/**
 * Validate that an object satisfies the AQBToolAdapter contract at runtime.
 * Checks for required fields: name (non-empty string), version (non-empty string),
 * and analyze (function).
 */
function validateAdapter(adapter: unknown): asserts adapter is AQBToolAdapter {
  if (adapter === null || adapter === undefined) {
    throw new Error('Adapter must not be null or undefined');
  }
  if (typeof adapter !== 'object') {
    throw new Error('Adapter must be an object');
  }

  const obj = adapter as Record<string, unknown>;

  if (typeof obj.name !== 'string' || obj.name.trim().length === 0) {
    throw new Error(
      'Adapter must have a non-empty "name" string property',
    );
  }

  if (typeof obj.version !== 'string' || obj.version.trim().length === 0) {
    throw new Error(
      'Adapter must have a non-empty "version" string property',
    );
  }

  if (typeof obj.analyze !== 'function') {
    throw new Error(
      'Adapter must have an "analyze" method',
    );
  }
}

// ─── Registry ───────────────────────────────────────────────────────────────

export class AdapterRegistry {
  private adapters: Map<string, AQBToolAdapter> = new Map();

  /**
   * Register an adapter. The adapter is keyed by its `name` property.
   * Throws if:
   *   - the adapter is missing required fields
   *   - an adapter with the same name is already registered
   */
  register(adapter: AQBToolAdapter): void {
    validateAdapter(adapter);

    const name = adapter.name;
    if (this.adapters.has(name)) {
      throw new Error(
        `Adapter "${name}" is already registered. Unregister it first to replace.`,
      );
    }

    this.adapters.set(name, adapter);
  }

  /**
   * Retrieve a registered adapter by name.
   * Returns undefined if no adapter with that name exists.
   */
  get(name: string): AQBToolAdapter | undefined {
    return this.adapters.get(name);
  }

  /**
   * Check whether an adapter with the given name is registered.
   */
  has(name: string): boolean {
    return this.adapters.has(name);
  }

  /**
   * List the names of all registered adapters, sorted alphabetically.
   */
  list(): string[] {
    return [...this.adapters.keys()].sort();
  }

  /**
   * Remove a registered adapter by name.
   * Returns true if the adapter was found and removed, false otherwise.
   */
  unregister(name: string): boolean {
    return this.adapters.delete(name);
  }

  /**
   * Remove all registered adapters. Useful for test teardown.
   */
  clear(): void {
    this.adapters.clear();
  }
}

// ─── Singleton ──────────────────────────────────────────────────────────────

/** Default global adapter registry instance. */
export const registry = new AdapterRegistry();
