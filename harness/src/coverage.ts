/**
 * Scorecard coverage: what was actually sampled.
 *
 * A score only speaks for the samples behind it. Every scorecard names the
 * samples, domains, categories and languages it covered, and is marked
 * incomplete, with reasons, when samples failed or were left out or when the
 * corpus manifest's targets are not met.
 */

import type { CorpusManifest } from './corpus/loader.js';
import type { CorpusSample } from './types.js';

export interface CoverageContext {
  /** Every sample in the corpus, before any domain or limit filter */
  corpus?: CorpusSample[];
  manifest?: CorpusManifest;
  /** Samples that raised an error or timed out */
  failed?: CorpusSample[];
}

export interface ScorecardCoverage {
  complete: boolean;
  incomplete_reasons: string[];
  samples: {
    /** null when the corpus was not supplied */
    in_corpus: number | null;
    evaluated: string[];
    failed: string[];
    not_selected: string[];
  };
  domains: Record<string, { evaluated: number; target?: number }>;
  /** Evaluated samples per 'domain/category' */
  categories: Record<string, number>;
  /** Manifest categories with no evaluated sample */
  categories_not_covered: string[];
  languages: Record<string, { evaluated: number; share: number; target_share?: number }>;
}

/**
 * @param samples - samples that were scored; any also listed as failed are
 *   counted as failed, not as evaluated
 */
export function computeCoverage(
  samples: CorpusSample[],
  context: CoverageContext = {},
): ScorecardCoverage {
  const { corpus, manifest } = context;
  const failed = context.failed ?? [];
  const failedIds = new Set(failed.map((s) => s.id));
  const evaluated = samples.filter((s) => !failedIds.has(s.id));
  const seen = new Set([...evaluated.map((s) => s.id), ...failedIds]);
  const notSelected = (corpus ?? []).filter((s) => !seen.has(s.id)).map((s) => s.id);

  const domains: ScorecardCoverage['domains'] = {};
  for (const [name, entry] of Object.entries(manifest?.domains ?? {})) {
    domains[name] = { evaluated: 0, target: entry.target_samples };
  }
  const categories: Record<string, number> = {};
  const languageCounts: Record<string, number> = {};
  for (const s of evaluated) {
    (domains[s.domain] ??= { evaluated: 0 }).evaluated++;
    const category = `${s.domain}/${s.category}`;
    categories[category] = (categories[category] ?? 0) + 1;
    languageCounts[s.language] = (languageCounts[s.language] ?? 0) + 1;
  }

  const categoriesNotCovered = Object.entries(manifest?.domains ?? {})
    .flatMap(([domain, entry]) => entry.categories.map((c) => `${domain}/${c}`))
    .filter((key) => !categories[key]);

  const languages = languageCoverage(languageCounts, evaluated.length, manifest);

  const reasons: string[] = [];
  if (evaluated.length === 0) reasons.push('no samples were evaluated');
  if (failedIds.size > 0) {
    reasons.push(
      `${failedIds.size} of ${seen.size} selected samples failed or timed out; ` +
      'their issues are counted as missed',
    );
  }
  if (notSelected.length > 0) {
    reasons.push(
      `${notSelected.length} of ${corpus!.length} corpus samples were not selected ` +
      '(domain or limit filter)',
    );
  }
  if (!corpus) reasons.push('corpus not supplied, so skipped samples are unknown');
  if (!manifest) {
    reasons.push('no manifest, so coverage of its targets is unknown');
  } else {
    reasons.push(...targetReasons(domains, categoriesNotCovered, languages, evaluated.length, manifest));
  }

  return {
    complete: reasons.length === 0,
    incomplete_reasons: reasons,
    samples: {
      in_corpus: corpus?.length ?? null,
      evaluated: evaluated.map((s) => s.id).sort(),
      failed: [...failedIds].sort(),
      not_selected: notSelected.sort(),
    },
    domains,
    categories,
    categories_not_covered: categoriesNotCovered,
    languages,
  };
}

/** Manifest language shares are strings like "35%"; 'other' takes the unlisted rest. */
function languageCoverage(
  counts: Record<string, number>,
  total: number,
  manifest?: CorpusManifest,
): ScorecardCoverage['languages'] {
  const targets = manifest?.languages ?? {};
  const result: ScorecardCoverage['languages'] = {};
  const entry = (name: string) => (result[name] ??= { evaluated: 0, share: 0 });

  for (const [name, target] of Object.entries(targets)) {
    entry(name).target_share = parseFloat(target) / 100;
  }
  for (const [language, count] of Object.entries(counts)) {
    const name = 'other' in targets && !(language in targets) ? 'other' : language;
    entry(name).evaluated += count;
  }
  for (const value of Object.values(result)) {
    value.share = total > 0 ? value.evaluated / total : 0;
  }
  return result;
}

function targetReasons(
  domains: ScorecardCoverage['domains'],
  categoriesNotCovered: string[],
  languages: ScorecardCoverage['languages'],
  evaluated: number,
  manifest: CorpusManifest,
): string[] {
  const reasons: string[] = [];

  const targeted = Object.values(domains).filter((d) => d.target !== undefined);
  const short = targeted.filter((d) => d.evaluated < d.target!);
  const total = manifest.total_target_samples ?? targeted.reduce((sum, d) => sum + d.target!, 0);
  if (short.length > 0 || evaluated < total) {
    reasons.push(
      `${short.length} of ${targeted.length} manifest domains are below their sample target ` +
      `(${evaluated} of ${total} samples overall)`,
    );
  }
  if (categoriesNotCovered.length > 0) {
    reasons.push(`manifest categories not covered: ${categoriesNotCovered.join(', ')}`);
  }
  const shortLanguages = Object.entries(languages)
    .filter(([, v]) => v.target_share !== undefined && v.share < v.target_share)
    .map(([name, v]) => `${name} ${percent(v.share)} of ${percent(v.target_share!)}`);
  if (shortLanguages.length > 0) {
    reasons.push(`languages below their manifest share: ${shortLanguages.join(', ')}`);
  }
  return reasons;
}

function percent(share: number): string {
  return `${Math.round(share * 1000) / 10}%`;
}

/** Plain-text block for terminal and Markdown output. */
export function formatCoverage(coverage: ScorecardCoverage | undefined): string {
  if (!coverage) return 'Coverage: not recorded; treat as incomplete';

  const { samples } = coverage;
  const list = (counts: Array<[string, number]>) =>
    counts.filter(([, n]) => n > 0).map(([name, n]) => `${name} ${n}`).join(', ') || 'none';
  const of = samples.in_corpus === null ? '' : ` of ${samples.in_corpus} in corpus`;
  const lines = [
    `Coverage: ${coverage.complete ? 'complete' : 'INCOMPLETE'}`,
    `  Samples: ${samples.evaluated.length} evaluated, ${samples.failed.length} failed, ` +
      `${samples.not_selected.length} not selected${of} (ids in JSON output)`,
    `  Domains: ${list(Object.entries(coverage.domains).map(([k, v]) => [k, v.evaluated]))}`,
    `  Categories: ${list(Object.entries(coverage.categories))}`,
    `  Languages: ${list(Object.entries(coverage.languages).map(([k, v]) => [k, v.evaluated]))}`,
  ];
  if (samples.failed.length > 0) lines.push(`  Failed: ${samples.failed.join(', ')}`);
  for (const reason of coverage.incomplete_reasons) lines.push(`  Incomplete: ${reason}`);
  return lines.join('\n');
}
