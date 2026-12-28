/**
 * CWE Taxonomy — Complete alias mapping for finding-to-ground-truth matching.
 *
 * Maps CWE IDs to common category names and vice versa.
 * Covers CWE Top 25 (2024), OWASP Top 10 (2021), and common
 * vulnerability families used across QE tools.
 */

/**
 * Complete CWE alias mapping for finding-to-ground-truth matching.
 * Maps CWE IDs to common category names and vice versa.
 * Each key is a CWE identifier; values are human-readable aliases.
 */
export const CWE_TAXONOMY: Record<string, string[]> = {
  // ─── Injection ──────────────────────────────────────────────────────────────
  'CWE-77':  ['command-injection-generic', 'generic-command-injection'],
  'CWE-78':  ['command-injection', 'os-injection', 'shell-injection', 'os-command-injection'],
  'CWE-79':  ['xss', 'cross-site-scripting', 'reflected-xss', 'stored-xss', 'dom-xss'],
  'CWE-89':  ['sql-injection', 'sqli', 'blind-sqli', 'second-order-sqli'],
  'CWE-90':  ['ldap-injection'],
  'CWE-91':  ['xml-injection', 'blind-xpath-injection'],
  'CWE-643': ['xpath-injection', 'xquery-injection'],
  'CWE-113': ['http-response-splitting', 'header-injection', 'crlf-injection'],
  'CWE-134': ['format-string', 'uncontrolled-format-string'],
  'CWE-470': ['unsafe-reflection', 'externally-controlled-class-selection'],
  'CWE-94':  ['code-injection', 'eval-injection', 'remote-code-execution'],
  'CWE-917': ['expression-language-injection', 'el-injection', 'ognl-injection'],

  // ─── Authentication ─────────────────────────────────────────────────────────
  'CWE-287': ['improper-authentication', 'auth-bypass', 'authentication-bypass'],
  'CWE-306': ['missing-authentication', 'no-authentication'],
  'CWE-307': ['brute-force', 'credential-stuffing', 'excessive-auth-attempts'],
  'CWE-384': ['session-fixation'],
  'CWE-522': ['weak-credentials', 'insufficiently-protected-credentials'],
  'CWE-798': ['hardcoded-secrets', 'hardcoded-credentials', 'hardcoded-password'],

  // ─── Access Control ─────────────────────────────────────────────────────────
  'CWE-269': ['privilege-escalation', 'improper-privilege', 'privilege-management'],
  'CWE-276': ['incorrect-default-permissions', 'default-permissions'],
  'CWE-284': ['improper-access-control', 'access-control'],
  'CWE-285': ['improper-authorization', 'authorization-failure'],
  'CWE-732': ['incorrect-permissions', 'permission-weakness', 'incorrect-permission', 'permission-assignment'],
  'CWE-862': ['missing-authorization', 'authz-bypass', 'authz-missing'],
  'CWE-863': ['incorrect-authorization', 'authz-incorrect'],

  // ─── Cryptography ───────────────────────────────────────────────────────────
  'CWE-310': ['cryptographic-issues', 'crypto-issues'],
  'CWE-326': ['inadequate-encryption-strength', 'weak-encryption'],
  'CWE-327': ['crypto-weakness', 'weak-cryptography', 'broken-crypto', 'weak-algorithm'],
  'CWE-328': ['weak-hash', 'reversible-hash', 'weak-hashing'],
  'CWE-330': ['insufficient-randomness', 'weak-random', 'predictable-random'],
  'CWE-338': ['weak-prng', 'cryptographically-weak-prng', 'insecure-random'],

  // ─── Memory Safety ──────────────────────────────────────────────────────────
  'CWE-119': ['buffer-overflow', 'buffer-overrun', 'memory-corruption'],
  'CWE-120': ['classic-buffer-overflow', 'strcpy-overflow'],
  'CWE-122': ['heap-buffer-overflow', 'heap-overflow'],
  'CWE-125': ['out-of-bounds-read', 'buffer-over-read', 'oob-read'],
  'CWE-126': ['buffer-over-read-length', 'heap-over-read'],
  'CWE-131': ['incorrect-buffer-size', 'buffer-size-calculation'],
  'CWE-190': ['integer-overflow', 'integer-wrap', 'integer-underflow'],
  'CWE-415': ['double-free'],
  'CWE-416': ['use-after-free', 'dangling-pointer', 'uaf'],
  'CWE-476': ['null-pointer-dereference', 'null-deref', 'nullptr-deref'],
  'CWE-369': ['divide-by-zero', 'division-by-zero'],
  'CWE-129': ['index-out-of-bounds', 'improper-array-index-validation', 'array-index-out-of-bounds'],
  'CWE-193': ['off-by-one', 'off-by-one-error'],
  'CWE-772': ['resource-leak', 'missing-resource-release'],
  'CWE-787': ['out-of-bounds-write', 'buffer-overflow-write', 'oob-write'],
  'CWE-824': ['uninitialized-pointer', 'access-uninitialized-pointer'],

  // ─── Information Disclosure ─────────────────────────────────────────────────
  'CWE-200': ['information-exposure', 'info-leak', 'information-disclosure'],
  'CWE-209': ['error-message-exposure', 'stack-trace-exposure', 'verbose-error'],
  'CWE-215': ['debug-information-exposure', 'debug-info-leak'],
  'CWE-532': ['log-injection', 'sensitive-log-data', 'information-in-logs'],
  'CWE-538': ['file-information-exposure', 'sensitive-file-exposure'],

  // ─── File / Path ────────────────────────────────────────────────────────────
  'CWE-22':  ['path-traversal', 'directory-traversal', 'lfi', 'rfi'],
  'CWE-23':  ['relative-path-traversal'],
  'CWE-59':  ['link-following', 'symlink-following'],
  'CWE-36':  ['absolute-path-traversal'],
  'CWE-73':  ['external-control-of-file', 'file-path-injection'],
  'CWE-434': ['unrestricted-upload', 'file-upload', 'dangerous-file-upload'],
  'CWE-829': ['untrusted-functionality', 'inclusion-of-untrusted-functionality'],

  // ─── Deserialization ────────────────────────────────────────────────────────
  'CWE-502': ['deserialization', 'insecure-deserialization', 'unsafe-deserialization'],

  // ─── SSRF ───────────────────────────────────────────────────────────────────
  'CWE-918': ['ssrf', 'server-side-request-forgery'],

  // ─── XXE ────────────────────────────────────────────────────────────────────
  'CWE-611': ['xxe', 'xml-external-entity', 'xml-entity-expansion'],

  // ─── CSRF ───────────────────────────────────────────────────────────────────
  'CWE-352': ['csrf', 'cross-site-request-forgery', 'xsrf'],

  // ─── DoS / Resource ─────────────────────────────────────────────────────────
  'CWE-400': ['resource-exhaustion', 'denial-of-service', 'dos'],
  'CWE-770': ['unrestricted-resource-allocation', 'resource-allocation'],
  'CWE-834': ['excessive-iteration', 'infinite-loop', 'loop-with-unreachable-exit'],

  // ─── Input Validation ───────────────────────────────────────────────────────
  'CWE-20':  ['input-validation', 'improper-input-validation', 'missing-input-validation'],

  // ─── Open Redirect ──────────────────────────────────────────────────────────
  'CWE-601': ['open-redirect', 'url-redirect', 'unvalidated-redirect'],

  // ─── Race Condition ─────────────────────────────────────────────────────────
  'CWE-362': ['race-condition-security', 'toctou', 'time-of-check-time-of-use'],

  // ─── Logging / Monitoring ───────────────────────────────────────────────────
  'CWE-778': ['insufficient-logging', 'missing-logging', 'inadequate-logging'],
};

/**
 * Reverse lookup: category name -> CWE ID.
 * Built automatically from CWE_TAXONOMY.
 */
export const CATEGORY_TO_CWE: Record<string, string> = buildReverseLookup();

function buildReverseLookup(): Record<string, string> {
  const reverse: Record<string, string> = {};
  for (const [cwe, aliases] of Object.entries(CWE_TAXONOMY)) {
    for (const alias of aliases) {
      reverse[alias] = cwe;
    }
  }
  return reverse;
}

/**
 * Look up all aliases for a category or CWE ID.
 * If the input is a CWE ID (e.g. "CWE-89"), returns all its aliases plus the CWE ID itself.
 * If the input is a category name (e.g. "sqli"), resolves to the CWE first, then returns all aliases.
 * Returns an empty array if not found in taxonomy.
 */
export function resolveAliases(category: string): string[] {
  const normalized = category.trim();

  // Direct CWE lookup
  if (CWE_TAXONOMY[normalized]) {
    return [normalized, ...CWE_TAXONOMY[normalized]];
  }

  // Reverse lookup: category name -> CWE -> all aliases
  const lowerNormalized = normalized.toLowerCase();
  const cweId = CATEGORY_TO_CWE[lowerNormalized];
  if (cweId && CWE_TAXONOMY[cweId]) {
    return [cweId, ...CWE_TAXONOMY[cweId]];
  }

  return [];
}

/**
 * Check if two categories are equivalent via CWE alias chain.
 * Returns true if both resolve to the same CWE group.
 */
export function categoriesMatch(a: string, b: string): boolean {
  if (a === b) return true;

  const aliasesA = resolveAliases(a);
  const aliasesB = resolveAliases(b);

  if (aliasesA.length === 0 || aliasesB.length === 0) return false;

  // Both must resolve to the same CWE ID (first element is always the CWE)
  return aliasesA[0] === aliasesB[0];
}
