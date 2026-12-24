/**
 * Finding Normalizer
 *
 * Translates raw tool output into standardized Finding[] arrays.
 * Implements the three-stage normalization pipeline from ADR-004:
 *   Stage 1: Raw tool output (SARIF, JSON, ESLint format, etc.)
 *   Stage 2: Parsed intermediate representation
 *   Stage 3: Validated Finding[] via Zod schema
 *
 * Supported formats:
 *   - SARIF (CodeQL, Semgrep SARIF mode)
 *   - ESLint JSON formatter output
 *   - Generic JSON with configurable field mappings
 */

import type { Finding, Domain, Severity } from '../types.js';
import { FindingSchema } from '../schemas.js';

// ─── Types ──────────────────────────────────────────────────────────────────

/** Format identifier for raw tool output. */
export type OutputFormat = 'sarif' | 'json' | 'eslint' | 'text' | 'custom';

/** Container for raw output from an external tool. */
export interface RawToolOutput {
  tool: string;
  raw: unknown;
  format: OutputFormat;
}

/**
 * Configurable field mappings for normalizing arbitrary JSON structures
 * into AQB Finding fields.
 */
export interface FieldMappings {
  /** JSON path or key for the finding ID (defaults to 'id'). */
  id?: string;
  /** JSON path or key for the domain. */
  domain?: string;
  /** Default domain to apply when the mapping key is absent. */
  defaultDomain?: Domain;
  /** JSON path or key for category. */
  category?: string;
  /** JSON path or key for severity. */
  severity?: string;
  /** Map from tool-specific severity strings to AQB Severity. */
  severityMap?: Record<string, Severity>;
  /** JSON path or key for confidence (0-1). */
  confidence?: string;
  /** Default confidence when absent. */
  defaultConfidence?: number;
  /** JSON path or key for the file path. */
  file?: string;
  /** JSON path or key for the start line. */
  lineStart?: string;
  /** JSON path or key for the end line. */
  lineEnd?: string;
  /** JSON path or key for the description. */
  description?: string;
  /** JSON path or key for the suggestion. */
  suggestion?: string;
  /** JSON path or key for a list of items to iterate (root-level). */
  items?: string;
}

// ─── SARIF Severity Mapping ─────────────────────────────────────────────────

const SARIF_SEVERITY_MAP: Record<string, Severity> = {
  error: 'high',
  warning: 'medium',
  note: 'low',
  none: 'info',
};

// ─── ESLint Severity Mapping ────────────────────────────────────────────────

const ESLINT_SEVERITY_MAP: Record<number, Severity> = {
  2: 'high',   // error
  1: 'medium', // warning
  0: 'info',   // off (when reported)
};

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Safely access a nested property by dot-separated path. */
function getNestedValue(obj: unknown, path: string): unknown {
  if (!path || typeof obj !== 'object' || obj === null) return undefined;
  const parts = path.split('.');
  let current: unknown = obj;
  for (const part of parts) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/** Generate a deterministic ID when the source does not provide one. */
function generateFindingId(tool: string, index: number): string {
  return `${tool}-finding-${index + 1}`;
}

/**
 * Validate a candidate finding against the Zod schema.
 * Returns the parsed Finding on success, or undefined if invalid.
 * Invalid findings are silently dropped per ADR-004 Stage 3 spec.
 */
function validateCandidate(candidate: unknown): Finding | undefined {
  const result = FindingSchema.safeParse(candidate);
  if (result.success) {
    return result.data as Finding;
  }
  return undefined;
}

// ─── SARIF Normalizer ───────────────────────────────────────────────────────

/**
 * Normalize SARIF v2.1.0 output into Finding[].
 *
 * Expects the standard SARIF envelope:
 *   { runs: [{ results: [...], tool: { driver: { rules: [...] } } }] }
 *
 * Maps:
 *   - ruleId / rule.id -> category
 *   - level -> severity (via SARIF_SEVERITY_MAP)
 *   - locations[0].physicalLocation -> location
 *   - message.text -> description
 */
export function normalizeSarif(sarif: unknown): Finding[] {
  if (typeof sarif !== 'object' || sarif === null) return [];

  const envelope = sarif as Record<string, unknown>;
  const runs = envelope.runs;
  if (!Array.isArray(runs)) return [];

  const findings: Finding[] = [];
  let index = 0;

  for (const run of runs) {
    if (typeof run !== 'object' || run === null) continue;
    const runObj = run as Record<string, unknown>;
    const results = runObj.results;
    if (!Array.isArray(results)) continue;

    // Build rule lookup for CWE mapping
    const ruleMap = buildSarifRuleMap(runObj);

    for (const result of results) {
      if (typeof result !== 'object' || result === null) continue;
      const r = result as Record<string, unknown>;

      const ruleId = (r.ruleId as string) ?? '';
      const level = (r.level as string) ?? 'warning';
      const message = extractSarifMessage(r);
      const location = extractSarifLocation(r);

      // Try to resolve CWE from rule metadata
      const category = ruleMap.get(ruleId) ?? ruleId;

      const candidate = {
        id: generateFindingId('sarif', index),
        domain: 'security' as Domain,
        category,
        severity: SARIF_SEVERITY_MAP[level] ?? 'medium',
        confidence: 0.8,
        location: {
          file: location.file,
          line_start: location.lineStart,
          line_end: location.lineEnd,
          ...(location.colStart !== undefined && { column_start: location.colStart }),
          ...(location.colEnd !== undefined && { column_end: location.colEnd }),
        },
        description: message,
      };

      const validated = validateCandidate(candidate);
      if (validated) {
        findings.push(validated);
      }
      index++;
    }
  }

  return findings;
}

/** Build a map from ruleId to CWE/category from SARIF tool.driver.rules. */
function buildSarifRuleMap(run: Record<string, unknown>): Map<string, string> {
  const map = new Map<string, string>();
  const tool = run.tool as Record<string, unknown> | undefined;
  if (!tool) return map;
  const driver = tool.driver as Record<string, unknown> | undefined;
  if (!driver) return map;
  const rules = driver.rules as Array<Record<string, unknown>> | undefined;
  if (!Array.isArray(rules)) return map;

  for (const rule of rules) {
    const id = rule.id as string;
    if (!id) continue;

    // Try to extract CWE from properties.tags or properties.cwe
    const props = rule.properties as Record<string, unknown> | undefined;
    if (props) {
      const cwe = props.cwe as string | undefined;
      if (cwe) {
        map.set(id, cwe);
        continue;
      }
      const tags = props.tags as string[] | undefined;
      if (Array.isArray(tags)) {
        const cweTag = tags.find((t) => t.startsWith('CWE-'));
        if (cweTag) {
          map.set(id, cweTag);
          continue;
        }
      }
    }
    // Fallback: use the rule ID itself
    map.set(id, id);
  }

  return map;
}

/** Extract message text from a SARIF result. */
function extractSarifMessage(result: Record<string, unknown>): string {
  const message = result.message as Record<string, unknown> | undefined;
  if (message && typeof message.text === 'string') {
    return message.text;
  }
  return 'No description available';
}

/** Extract location from a SARIF result's locations[0].physicalLocation. */
function extractSarifLocation(result: Record<string, unknown>): {
  file: string;
  lineStart: number;
  lineEnd: number;
  colStart?: number;
  colEnd?: number;
} {
  const locations = result.locations as Array<Record<string, unknown>> | undefined;
  if (!Array.isArray(locations) || locations.length === 0) {
    return { file: 'unknown', lineStart: 0, lineEnd: 0 };
  }

  const physical = locations[0].physicalLocation as Record<string, unknown> | undefined;
  if (!physical) {
    return { file: 'unknown', lineStart: 0, lineEnd: 0 };
  }

  const artifactLocation = physical.artifactLocation as Record<string, unknown> | undefined;
  const file = (artifactLocation?.uri as string) ?? 'unknown';

  const region = physical.region as Record<string, unknown> | undefined;
  if (!region) {
    return { file, lineStart: 0, lineEnd: 0 };
  }

  return {
    file,
    lineStart: (region.startLine as number) ?? 0,
    lineEnd: (region.endLine as number) ?? (region.startLine as number) ?? 0,
    colStart: region.startColumn as number | undefined,
    colEnd: region.endColumn as number | undefined,
  };
}

// ─── ESLint Normalizer ──────────────────────────────────────────────────────

/**
 * Normalize ESLint JSON formatter output into Finding[].
 *
 * Expects ESLint's standard JSON format:
 *   [{ filePath, messages: [{ ruleId, severity, line, endLine, column, endColumn, message }] }]
 */
export function normalizeEslintOutput(output: unknown): Finding[] {
  if (!Array.isArray(output)) return [];

  const findings: Finding[] = [];
  let index = 0;

  for (const fileResult of output) {
    if (typeof fileResult !== 'object' || fileResult === null) continue;
    const fr = fileResult as Record<string, unknown>;
    const filePath = (fr.filePath as string) ?? 'unknown';
    const messages = fr.messages;
    if (!Array.isArray(messages)) continue;

    for (const msg of messages) {
      if (typeof msg !== 'object' || msg === null) continue;
      const m = msg as Record<string, unknown>;

      const ruleId = (m.ruleId as string) ?? 'unknown-rule';
      const severity = typeof m.severity === 'number'
        ? ESLINT_SEVERITY_MAP[m.severity] ?? 'medium'
        : 'medium';
      const line = (m.line as number) ?? 0;
      const endLine = (m.endLine as number) ?? line;
      const column = m.column as number | undefined;
      const endColumn = m.endColumn as number | undefined;
      const message = (m.message as string) ?? 'No description available';

      const candidate = {
        id: generateFindingId('eslint', index),
        domain: 'quality' as Domain,
        category: ruleId,
        severity,
        confidence: 0.9,
        location: {
          file: filePath,
          line_start: line,
          line_end: endLine,
          ...(column !== undefined && { column_start: column }),
          ...(endColumn !== undefined && { column_end: endColumn }),
        },
        description: message,
      };

      const validated = validateCandidate(candidate);
      if (validated) {
        findings.push(validated);
      }
      index++;
    }
  }

  return findings;
}

// ─── Generic JSON Normalizer ────────────────────────────────────────────────

/**
 * Normalize arbitrary JSON output into Finding[] using configurable field mappings.
 *
 * The `json` parameter should be an array of objects, or an object containing
 * an array at the key specified by `mappings.items`.
 */
export function normalizeGenericJson(
  json: unknown,
  mappings: FieldMappings,
): Finding[] {
  let items: unknown[];

  if (Array.isArray(json)) {
    items = json;
  } else if (typeof json === 'object' && json !== null && mappings.items) {
    const nested = getNestedValue(json, mappings.items);
    if (Array.isArray(nested)) {
      items = nested;
    } else {
      return [];
    }
  } else {
    return [];
  }

  const findings: Finding[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (typeof item !== 'object' || item === null) continue;

    const rawSeverity = mappings.severity
      ? String(getNestedValue(item, mappings.severity) ?? '')
      : '';
    const severity: Severity = mappings.severityMap?.[rawSeverity]
      ?? (isValidSeverity(rawSeverity) ? rawSeverity : 'medium');

    const rawConfidence = mappings.confidence
      ? Number(getNestedValue(item, mappings.confidence))
      : NaN;
    const confidence = Number.isFinite(rawConfidence)
      ? rawConfidence
      : (mappings.defaultConfidence ?? 0.5);

    const lineStart = Number(
      mappings.lineStart ? getNestedValue(item, mappings.lineStart) : 0,
    ) || 0;
    const lineEnd = Number(
      mappings.lineEnd ? getNestedValue(item, mappings.lineEnd) : lineStart,
    ) || lineStart;

    const candidate = {
      id: mappings.id
        ? String(getNestedValue(item, mappings.id) ?? generateFindingId('generic', i))
        : generateFindingId('generic', i),
      domain: mappings.domain
        ? (getNestedValue(item, mappings.domain) as Domain) ?? mappings.defaultDomain ?? 'quality'
        : mappings.defaultDomain ?? ('quality' as Domain),
      category: mappings.category
        ? String(getNestedValue(item, mappings.category) ?? 'unknown')
        : 'unknown',
      severity,
      confidence,
      location: {
        file: mappings.file
          ? String(getNestedValue(item, mappings.file) ?? 'unknown')
          : 'unknown',
        line_start: lineStart,
        line_end: lineEnd,
      },
      description: mappings.description
        ? String(getNestedValue(item, mappings.description) ?? 'No description')
        : 'No description',
      ...(mappings.suggestion && {
        suggestion: String(getNestedValue(item, mappings.suggestion) ?? ''),
      }),
    };

    const validated = validateCandidate(candidate);
    if (validated) {
      findings.push(validated);
    }
  }

  return findings;
}

/** Type guard: check whether a string is a valid AQB Severity value. */
function isValidSeverity(value: string): value is Severity {
  return ['critical', 'high', 'medium', 'low', 'info'].includes(value);
}
