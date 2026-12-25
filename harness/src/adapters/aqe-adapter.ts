/**
 * AQE Adapter (STUB)
 *
 * Wraps the Agentic QE (AQE) v3 MCP tools for use within the AQB evaluation
 * harness. Currently a stub that returns empty results — the MCP integration
 * is not yet implemented.
 *
 * STATUS: Stub. Returns empty findings. Not functional for evaluation.
 *
 * Once the MCP server is available, `runTool` can dispatch to:
 *   - mcp__agentic-qe__security_scan_comprehensive
 *   - mcp__agentic-qe__defect_predict
 *   - mcp__agentic-qe__quality_assess
 *   - etc.
 *
 * The `createAQEFindings` helper maps AQE-native output (which already uses
 * AQB-compatible fields) into validated Finding[].
 */

import { BaseAdapter } from './base-adapter.js';
import type { AdapterSample, Finding, Domain, Severity } from '../types.js';
import type { RawToolOutput } from './normalizer.js';
import { FindingSchema } from '../schemas.js';

// ─── AQE Output Types ────────────────────────────────────────────────────────

/** Shape of a single finding returned by AQE MCP tools. */
export interface AQEFinding {
  domain: string;
  type: string;
  severity: string;
  location: {
    file: string;
    line_start: number;
    line_end: number;
    column_start?: number;
    column_end?: number;
  };
  explanation: string;
  confidence?: number;
  suggestion?: string;
  metadata?: Record<string, unknown>;
}

/** Shape of raw AQE MCP tool output. */
export interface AQERawOutput {
  results: AQEFinding[];
  tool_version?: string;
  scan_duration_ms?: number;
  token_usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

// ─── Finding Factory ─────────────────────────────────────────────────────────

/**
 * Map AQE-specific output into validated Finding[].
 *
 * AQE already uses AQB-compatible output, so the mapping is mostly direct.
 * Each finding is validated through the Zod schema; invalid entries are
 * silently dropped.
 */
export function createAQEFindings(raw: AQERawOutput): Finding[] {
  if (!raw || !Array.isArray(raw.results)) {
    return [];
  }

  const findings: Finding[] = [];

  for (let i = 0; i < raw.results.length; i++) {
    const aqeFinding = raw.results[i];
    if (!aqeFinding || typeof aqeFinding !== 'object') continue;

    const candidate = {
      id: `aqe-finding-${i + 1}`,
      domain: aqeFinding.domain as Domain,
      category: aqeFinding.type ?? 'unknown',
      severity: (aqeFinding.severity ?? 'medium') as Severity,
      confidence: normalizeConfidence(aqeFinding.confidence),
      location: {
        file: aqeFinding.location?.file ?? 'unknown',
        line_start: aqeFinding.location?.line_start ?? 0,
        line_end: aqeFinding.location?.line_end ?? aqeFinding.location?.line_start ?? 0,
        ...(aqeFinding.location?.column_start !== undefined && {
          column_start: aqeFinding.location.column_start,
        }),
        ...(aqeFinding.location?.column_end !== undefined && {
          column_end: aqeFinding.location.column_end,
        }),
      },
      description: aqeFinding.explanation ?? 'No description available',
      ...(aqeFinding.suggestion && { suggestion: aqeFinding.suggestion }),
      ...(aqeFinding.metadata && { metadata: aqeFinding.metadata }),
    };

    const result = FindingSchema.safeParse(candidate);
    if (result.success) {
      findings.push(result.data as Finding);
    }
  }

  return findings;
}

/**
 * Normalize a confidence value to the 0-1 range.
 * Returns 0.5 as a default when the value is missing or invalid.
 */
function normalizeConfidence(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 0.5;
  }
  return Math.max(0, Math.min(1, value));
}

// ─── Adapter ─────────────────────────────────────────────────────────────────

export class AQEAdapter extends BaseAdapter {
  name = 'aqe';
  version = '3.0.0';

  private mcpAvailable = false;

  /**
   * Check whether the AQE MCP server is reachable.
   * Logs a warning if unavailable; the adapter falls back to mock mode.
   */
  async setup(): Promise<void> {
    try {
      // In a real implementation this would attempt to call
      // mcp__agentic-qe__aqe_health to verify connectivity.
      // For now, MCP tools are not directly callable from adapter code,
      // so we default to unavailable.
      this.mcpAvailable = false;

      if (!this.mcpAvailable) {
        console.warn(
          '[AQEAdapter] AQE MCP server is not available. ' +
          'Running in mock mode: analyze() will fail on every sample.',
        );
      }
    } catch {
      this.mcpAvailable = false;
      console.warn(
        '[AQEAdapter] Failed to connect to AQE MCP server. ' +
        'Running in mock mode.',
      );
    }
  }

  /**
   * Execute AQE analysis on a corpus sample.
   *
   * When the MCP server is available, this dispatches to the appropriate
   * AQE tool based on the sample's domain. In mock mode, returns empty
   * results.
   */
  async runTool(sample: AdapterSample): Promise<RawToolOutput> {
    // Not "no findings": nothing reviewed the sample, and the runner must see that.
    if (!this.mcpAvailable) {
      throw new Error('AQE adapter is a stub with no connection to AQE: it reviewed nothing');
    }

    // Future: dispatch to domain-specific MCP tools
    // e.g. security -> mcp__agentic-qe__security_scan_comprehensive
    //      defects  -> mcp__agentic-qe__defect_predict
    //      quality  -> mcp__agentic-qe__quality_assess
    return {
      tool: 'aqe',
      raw: await this.callMCPTool(sample),
      format: 'custom',
    };
  }

  /**
   * Override the base normalize to use the AQE-specific finding mapper.
   */
  protected normalize(output: RawToolOutput): Finding[] {
    return createAQEFindings(output.raw as AQERawOutput);
  }

  /**
   * Check whether the adapter is running in mock mode.
   */
  isMockMode(): boolean {
    return !this.mcpAvailable;
  }

  /**
   * Placeholder for actual MCP tool invocation.
   * Will be replaced with real MCP client calls when the integration is ready.
   */
  private async callMCPTool(_sample: AdapterSample): Promise<AQERawOutput> {
    // Stub — real implementation will use domain-routing logic
    return { results: [] };
  }
}
