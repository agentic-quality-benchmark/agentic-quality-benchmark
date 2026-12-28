/**
 * Cross-Domain Category Normalizer
 *
 * Normalizes category strings for consistent matching across tools.
 * Handles case differences, separators, common abbreviations, and CWE aliases.
 */

import { CWE_TAXONOMY, CATEGORY_TO_CWE, resolveAliases } from './cwe-taxonomy.js';

/**
 * Common abbreviation expansions.
 * Maps short forms to their canonical category names.
 */
const ABBREVIATION_MAP: Record<string, string> = {
  'sqli':   'sql-injection',
  'xss':    'cross-site-scripting',
  'csrf':   'cross-site-request-forgery',
  'xsrf':   'cross-site-request-forgery',
  'xxe':    'xml-external-entity',
  'ssrf':   'server-side-request-forgery',
  'lfi':    'local-file-inclusion',
  'rfi':    'remote-file-inclusion',
  'dos':    'denial-of-service',
  'rce':    'remote-code-execution',
  'idor':   'insecure-direct-object-reference',
  'uaf':    'use-after-free',
  'oob':    'out-of-bounds',
  'toctou': 'time-of-check-time-of-use',
};

/**
 * Prefixes stripped during normalization.
 */
const STRIPPED_PREFIXES = ['cwe-', 'owasp-', 'rule-', 'check-'];

/**
 * Normalize a category string for consistent matching across tools.
 *
 * Normalization rules (applied in order):
 * 1. Trim whitespace and lowercase
 * 2. Replace spaces and underscores with hyphens
 * 3. Strip common prefixes: "cwe-", "owasp-", "rule-", "check-"
 * 4. Resolve CWE IDs to their primary alias (e.g. "CWE-89" -> "sql-injection")
 * 5. Expand common abbreviations (e.g. "sqli" -> "sql-injection")
 */
export function normalizeCategory(category: string): string {
  // Step 1: Trim and lowercase
  let result = category.trim().toLowerCase();

  // Step 2: Replace spaces and underscores with hyphens
  result = result.replace(/[\s_]+/g, '-');

  // Special handling: CWE IDs should be resolved before prefix stripping
  // Check if this is a CWE reference (e.g., "cwe-89" after lowercase)
  const cweMatch = result.match(/^cwe-(\d+)$/);
  if (cweMatch) {
    const cweId = `CWE-${cweMatch[1]}`;
    const aliases = CWE_TAXONOMY[cweId];
    if (aliases && aliases.length > 0) {
      return aliases[0]; // Return primary alias
    }
    // Unknown CWE: strip prefix and return the number
    return cweMatch[1];
  }

  // Step 3: Strip known prefixes
  for (const prefix of STRIPPED_PREFIXES) {
    if (result.startsWith(prefix)) {
      result = result.slice(prefix.length);
      break;
    }
  }

  // Step 4: Expand abbreviations
  if (ABBREVIATION_MAP[result]) {
    result = ABBREVIATION_MAP[result];
  }

  return result;
}

/**
 * Domain groupings for category compatibility scoring.
 * Maps domain-level concepts to sets of CWE IDs for same-domain detection.
 */
const DOMAIN_CWE_GROUPS: Record<string, string[]> = {
  injection:     ['CWE-77', 'CWE-78', 'CWE-79', 'CWE-89', 'CWE-90', 'CWE-91', 'CWE-94', 'CWE-113', 'CWE-134', 'CWE-643', 'CWE-917'],
  auth:          ['CWE-287', 'CWE-306', 'CWE-307', 'CWE-384', 'CWE-522', 'CWE-798'],
  access:        ['CWE-269', 'CWE-276', 'CWE-284', 'CWE-285', 'CWE-732', 'CWE-862', 'CWE-863'],
  crypto:        ['CWE-310', 'CWE-326', 'CWE-327', 'CWE-328', 'CWE-330', 'CWE-338'],
  memory:        ['CWE-119', 'CWE-120', 'CWE-122', 'CWE-125', 'CWE-126', 'CWE-131', 'CWE-190', 'CWE-415', 'CWE-416', 'CWE-476', 'CWE-787', 'CWE-824'],
  info:          ['CWE-200', 'CWE-209', 'CWE-215', 'CWE-532', 'CWE-538'],
  file:          ['CWE-22', 'CWE-23', 'CWE-36', 'CWE-59', 'CWE-73', 'CWE-434', 'CWE-829'],
  dos:           ['CWE-400', 'CWE-770', 'CWE-834'],
};

/**
 * Resolve a category to its CWE ID, if possible.
 * Works for both "CWE-89" style and alias names like "sql-injection".
 */
function resolveToCwe(category: string): string | null {
  const lower = category.trim().toLowerCase();
  const cweMatch = lower.match(/^cwe-(\d+)$/);
  if (cweMatch) {
    const cweId = `CWE-${cweMatch[1]}`;
    return CWE_TAXONOMY[cweId] ? cweId : null;
  }
  return CATEGORY_TO_CWE[lower] ?? null;
}

/**
 * Find which domain group a CWE belongs to.
 */
function findDomainGroup(cweId: string): string | null {
  for (const [group, cwes] of Object.entries(DOMAIN_CWE_GROUPS)) {
    if (cwes.includes(cweId)) {
      return group;
    }
  }
  return null;
}

/**
 * Compute category compatibility score between two categories.
 *
 * Returns a score from 0 to 1:
 * - 1.0: Exact match (after normalization)
 * - 0.8: CWE alias match (both resolve to the same CWE)
 * - 0.4: Same domain group (e.g., both are injection types)
 * - 0.0: No relationship found
 */
export function categoryCompatibility(a: string, b: string): number {
  // Exact match after normalization
  const normA = normalizeCategory(a);
  const normB = normalizeCategory(b);
  if (normA === normB) return 1.0;

  // CWE alias match
  const cweA = resolveToCwe(a);
  const cweB = resolveToCwe(b);

  if (cweA && cweB && cweA === cweB) return 0.8;

  // Same domain group
  if (cweA && cweB) {
    const groupA = findDomainGroup(cweA);
    const groupB = findDomainGroup(cweB);
    if (groupA && groupB && groupA === groupB) return 0.4;
  }

  // Check if either resolves to a known CWE and shares aliases
  const aliasesA = resolveAliases(a);
  const aliasesB = resolveAliases(b);

  if (aliasesA.length > 0 && aliasesB.length > 0) {
    // Same CWE group
    if (aliasesA[0] === aliasesB[0]) return 0.8;

    // Check domain group via resolved CWE IDs
    const groupA = findDomainGroup(aliasesA[0]);
    const groupB = findDomainGroup(aliasesB[0]);
    if (groupA && groupB && groupA === groupB) return 0.4;
  }

  return 0.0;
}
