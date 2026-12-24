/**
 * Base Adapter
 *
 * Abstract base class providing common functionality for AQBToolAdapter
 * implementations. Concrete adapters extend this class and implement
 * `runTool()` to execute their specific tool and return raw output.
 *
 * The three-stage normalization pipeline (ADR-004) is handled here:
 *   Stage 1: runTool() — adapter executes the tool, collects raw output
 *   Stage 2: normalize() — translates raw output into candidate findings
 *   Stage 3: Zod validation (inside normalizer functions)
 */

import type { AQBToolAdapter, AdapterSample, Finding } from '../types.js';
import {
  normalizeSarif,
  normalizeEslintOutput,
  normalizeGenericJson,
} from './normalizer.js';
import type { RawToolOutput, FieldMappings } from './normalizer.js';

export abstract class BaseAdapter implements AQBToolAdapter {
  abstract name: string;
  abstract version: string;

  /**
   * Field mappings for generic JSON normalization.
   * Subclasses can override to customize mapping behavior.
   */
  protected fieldMappings?: FieldMappings;

  /**
   * Execute the underlying tool against a corpus sample and return raw output.
   * Concrete adapters must implement this method.
   */
  abstract runTool(sample: AdapterSample): Promise<RawToolOutput>;

  /**
   * Analyze a corpus sample by running the tool and normalizing its output.
   * This is the main entry point called by the evaluation harness.
   */
  async analyze(sample: AdapterSample): Promise<Finding[]> {
    const raw = await this.runTool(sample);
    return this.normalize(raw);
  }

  /**
   * Normalize raw tool output into validated Finding[].
   * Routes to the appropriate normalizer based on the output format.
   */
  protected normalize(output: RawToolOutput): Finding[] {
    switch (output.format) {
      case 'sarif':
        return normalizeSarif(output.raw);
      case 'eslint':
        return normalizeEslintOutput(output.raw);
      case 'json':
      case 'custom':
        return normalizeGenericJson(
          output.raw,
          this.fieldMappings ?? {},
        );
      case 'text':
        // Text format requires custom parsing; subclasses should override normalize()
        return [];
      default:
        return [];
    }
  }

  /**
   * Optional setup hook. Called before an evaluation run begins.
   * Override to pull Docker images, start services, etc.
   */
  async setup(): Promise<void> {
    // Default: no-op
  }

  /**
   * Optional teardown hook. Called after an evaluation run completes.
   * Override to stop services, clean up temp files, etc.
   */
  async teardown(): Promise<void> {
    // Default: no-op
  }
}
