/**
 * Issue-type vocabulary per domain.
 *
 * This is the label space, not the label: the set of `type` values ground
 * truth uses in each domain. It is safe to show to a tool (and the LLM
 * adapter does) so that findings can be matched on type without the matcher
 * having to give credit for "something is wrong near here".
 *
 * Security findings use CWE ids; any CWE id or a known alias is accepted,
 * the list here is the subset the v0.1 corpus contains.
 */

import type { Domain } from './types.js';

export const DOMAIN_ISSUE_TYPES: Record<Domain, readonly string[]> = {
  security: [
    'CWE-22', 'CWE-78', 'CWE-79', 'CWE-89', 'CWE-90', 'CWE-113', 'CWE-134', 'CWE-327', 'CWE-328',
    'CWE-330', 'CWE-338', 'CWE-470', 'CWE-601', 'CWE-643', 'CWE-798', 'CWE-918',
  ],
  defects: [
    'null-deref', 'race-condition', 'off-by-one', 'resource-leak', 'state-corruption', 'type-confusion',
    'integer-overflow', 'divide-by-zero', 'index-out-of-bounds',
    // A wrong result with no narrower class: real bugs imported from project history
    'logic-error',
  ],
  'test-generation': ['edge-case', 'mutation-seeded', 'boundary-condition', 'error-path'],
  'coverage-analysis': ['uncovered-branch', 'uncovered-line', 'dead-code', 'unreachable-code'],
  quality: ['code-smell', 'complexity', 'duplication', 'maintainability'],
  requirements: ['ambiguity', 'incompleteness', 'inconsistency', 'untestable'],
  'code-intelligence': ['high-impact-change', 'dependency-risk', 'change-coupling'],
  contracts: ['breaking-change', 'schema-violation', 'api-incompatibility'],
  accessibility: ['WCAG-1.1.1', 'WCAG-1.4.3', 'WCAG-2.1.1', 'WCAG-2.1.2', 'WCAG-4.1.2'],
  performance: ['latency-regression', 'memory-leak', 'n-plus-one'],
  'chaos-resilience': ['cascade-failure', 'circuit-breaker-missing', 'retry-storm', 'timeout-handling'],
  'enterprise-integration': ['protocol-violation', 'schema-mismatch', 'message-format-error'],
  'flaky-tests': ['non-deterministic', 'timing-dependent', 'order-dependent'],
  'visual-regression': ['layout-shift', 'visual-diff', 'responsive-break', 'screenshot-mismatch'],
  // Clean-code samples are presented to adapters as 'defects'; they have no issue types.
  'fabrication-stress-test': [],
};

/** Issue types a tool may report for a domain. */
export function issueTypesFor(domain: Domain): readonly string[] {
  return DOMAIN_ISSUE_TYPES[domain] ?? [];
}
