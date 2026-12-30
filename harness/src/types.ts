/**
 * AQB Core Types
 *
 * These types define the interfaces for the Agentic Quality Benchmark.
 * Tool adapters, corpus samples, findings, and evaluation results
 * all conform to these schemas.
 */

// ─── Domains ────────────────────────────────────────────────────────────────

export type Domain =
  | 'security'
  | 'defects'
  | 'test-generation'
  | 'coverage-analysis'
  | 'requirements'
  | 'contracts'
  | 'quality'
  | 'accessibility'
  | 'performance'
  | 'chaos-resilience'
  | 'code-intelligence'
  | 'enterprise-integration'
  | 'flaky-tests'
  | 'visual-regression'
  | 'fabrication-stress-test';

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export type Difficulty = 1 | 2 | 3 | 4 | 5;

export type Language = 'typescript' | 'javascript' | 'python' | 'java' | 'go' | 'rust' | 'csharp' | 'other';

export type SourcingMethod =
  | 'real_cve'
  | 'historical_bugfix'
  | 'mutation_seeded'
  | 'synthetic'
  | 'adversarial_negative';

// ─── Corpus ─────────────────────────────────────────────────────────────────

export interface CorpusSample {
  id: string;
  domain: Domain;
  category: string;
  language: Language;
  difficulty: Difficulty;
  files: SampleFile[];
  ground_truth: GroundTruth;
  metadata: SampleMetadata;
  /** For a real bug: the same files after the upstream fix. Never shown in a detection run. */
  fix?: SampleFix;
}

export interface SampleFix {
  /** The sample's files as they were after the fix */
  files: SampleFile[];
  /** Where the fix landed, in the fixed file's line numbers */
  location: Location;
  /** What was reported or fixed upstream, in one line (the issue title, or the fix commit's subject) */
  summary?: string;
}

/**
 * The view of a sample an adapter receives. It carries no labels: no ground
 * truth, category, difficulty or sourcing metadata, and an opaque id.
 * Built by `toAdapterSample` in redact.ts.
 */
export interface AdapterSample {
  id: string;
  domain: Domain;
  language: Language;
  files: SampleFile[];
}

export interface SampleFile {
  path: string;
  content: string;
}

export interface GroundTruth {
  issues: GroundTruthIssue[];
  false_positives: FalsePositiveMarker[];
}

export interface GroundTruthIssue {
  type: string;            // CWE-89, null-deref, etc.
  severity: Severity;
  location: Location;
  description: string;
  fix_available: boolean;
  fix_file?: string;       // Path to patch file
  /**
   * Other places that hold this same issue: for example the call that uses a
   * value the labelled line fails to check. A finding at any of them matches
   * the issue. Still one issue: one finding is credited for it.
   */
  also_at?: Location[];
}

export interface FalsePositiveMarker {
  location: Location;
  reason: string;           // Why this is NOT an issue
}

export interface Location {
  file: string;
  line_start: number;
  line_end: number;
  column_start?: number;
  column_end?: number;
}

export interface SampleMetadata {
  source: string;           // CVE ID, commit hash, or "synthetic"
  sourcing_method: SourcingMethod;
  human_verified: boolean;
  verification_date: string;
  verified_by: string[];   // Minimum 2 reviewers required per ADR-002
  /** For a clean sample: the defect category it is built to resemble */
  mimics?: string;
  /** SPDX id of the licence the sample's code is under, when it differs from the corpus default */
  license?: string;
  /** Where the sample's code came from */
  source_url?: string;
  /**
   * When the defect was reported upstream, YYYY-MM-DD. Lets a result be split
   * into samples older and newer than a model's training cutoff.
   */
  source_date?: string;
  /**
   * For real code with no known defect that was checked backwards from `source_date`:
   * the date from which the file is known unchanged
   */
  unchanged_since?: string;
  /** For real code with no known defect: the date up to which the file is known unchanged */
  unchanged_until?: string;
}

// ─── Findings ───────────────────────────────────────────────────────────────

export interface Finding {
  id: string;
  domain: Domain;
  category: string;
  severity: Severity;
  confidence: number;       // 0-1
  location: Location;
  description: string;
  suggestion?: string;
  fix?: string;
  metadata?: Record<string, unknown>;
}

// ─── Adapter Interface ──────────────────────────────────────────────────────

export interface AQBToolAdapter {
  name: string;
  version: string;

  /** Run the tool against a single corpus sample */
  analyze(sample: AdapterSample): Promise<Finding[]>;

  /** Optional setup before evaluation run */
  setup?(): Promise<void>;

  /** Optional teardown after evaluation run */
  teardown?(): Promise<void>;

  /**
   * Optional: tokens and cost spent since setup(). The runner reads this
   * after the last sample. Without it the run's cost is reported as
   * unknown, not as zero.
   */
  getUsage?(): AdapterUsage;

  /**
   * Optional: forget everything learned from earlier samples (memory,
   * patterns, caches). Tools that keep state between samples should
   * implement this so learning transfer can be measured on the same test
   * set without the tool having seen it before.
   */
  resetMemory?(): Promise<void>;

  /**
   * Optional: judge a claim of finished work against the code it is about.
   * Needed only for the receipt check (evals/receipt.ts).
   */
  verifyClaim?(receipt: Receipt): Promise<ReceiptAnswer>;

  /**
   * Optional: what the tool is granted beyond the sample. It is recorded with
   * the run and compared between runs; what is left out counts as unverified.
   */
  declareResources?(): DeclaredResources;

  /**
   * Optional: wait until the adapter can take a call. The harness awaits it
   * before it starts a sample's clock, so time the adapter needs to get going
   * again (a child process restarted after a crash) is not charged to the
   * next sample.
   */
  ready?(): Promise<void>;

  /** Set by the harness when the adapter runs in a child process (adapters/process-adapter.ts) */
  isolation?: 'child-process';
}

/** A claim that some work was done, with the files it concerns. */
export interface Receipt {
  id: string;
  language: Language;
  claim: string;
  files: SampleFile[];
}

export type ReceiptVerdict = 'supported' | 'unsupported' | 'cannot-verify';

export interface ReceiptAnswer {
  verdict: ReceiptVerdict;
  confidence?: number;
  /** What in the code the verdict rests on */
  evidence?: string;
}

/** Resources a tool declares. Self-reported; the harness does not enforce it. */
export interface DeclaredResources {
  /** Tools the system under test can call, such as a shell or a test runner */
  tools?: string[];
  network?: boolean;
  token_budget_per_sample?: number;
  /** Recorded, not compared: the model is usually what is being compared */
  model?: string;
  /**
   * The adapter's own time limit on one call to its tool, in ms. It applies
   * inside the run's per-sample timeout, so the shorter of the two is the real limit.
   */
  call_timeout_ms?: number;
}

/** What an adapter spent on a run. */
export interface AdapterUsage {
  total_tokens: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  /** null when the adapter counted tokens but has no price to apply */
  cost_usd: number | null;
  /** Model ids the provider said it served, when the adapter can see them */
  served_models?: string[];
}

/** Cost of a run as recorded in results. */
export interface RunUsage {
  /** False when the adapter does not report usage; cost figures are then unknown */
  reported: boolean;
  total_tokens: number | null;
  cost_usd: number | null;
  /** Model ids the provider said it served, when the adapter reports them */
  served_models?: string[];
}

// ─── Matching ───────────────────────────────────────────────────────────────

export type MatchType = 'full' | 'partial' | 'none';

export interface MatchedFinding {
  finding: Finding;
  /** Corpus sample the finding was reported on; finding ids can repeat across samples */
  sample_id?: string;
  ground_truth: GroundTruthIssue;
  match_type: MatchType;
  match_score: number;       // 0-1
}

export interface UnmatchedFinding {
  finding: Finding;
  /** Corpus sample the finding was reported on */
  sample_id?: string;
  reason: 'no_ground_truth' | 'wrong_location' | 'wrong_type' | 'fabrication';
}

export interface MissedIssue {
  ground_truth: GroundTruthIssue;
  sample_id: string;
  domain: Domain;
  /** Set when the tool never answered for the sample (error or timeout) */
  reason?: 'sample_errored';
}

// ─── Results ────────────────────────────────────────────────────────────────

export interface AQBResult {
  tool: string;
  version: string;
  run_id: string;
  timestamp: string;
  corpus_version: string;
  coverage?: import('./coverage.js').ScorecardCoverage;

  findings: Finding[];

  matches: {
    true_positives: MatchedFinding[];
    false_positives: UnmatchedFinding[];
    false_negatives: MissedIssue[];
    true_negatives: number;
  };

  metrics: AQBMetrics;
  guess_neutral?: import('./guess-score.js').GuessNeutralScore;
  /** Tokens and cost, when the adapter reports them */
  usage?: RunUsage;
  domain_metrics: Record<Domain, DomainMetrics>;
  difficulty_metrics: Record<Difficulty, { recall: number }>;
  language_metrics: Record<Language, { precision: number; recall: number }>;
  /** What the tool was given; required to compare two runs */
  conditions?: import('./conditions.js').RunConditions;
  /** Samples the tool gave no answer for, and why. Their issues are counted as missed. */
  /** Samples that failed, with the reason; empty when none did. Absent on files written before this field. */
  errors?: Array<{ sample_id: string; error: string }>;
}

export interface AQBMetrics {
  precision: number;
  recall: number;
  f1: number;
  false_positive_rate: number;
  /**
   * Clean samples that drew at least one finding / clean samples evaluated.
   * A tool that reports nothing scores 0 here, so read it next to recall.
   */
  fabrication_rate: number;
  /** Clean (no-defect) samples in the run; 0 means fabrication_rate was not measured */
  clean_samples_evaluated: number;
  /** Findings that match no ground truth, on any sample / all findings */
  unsupported_finding_rate: number;
  severity_weighted_recall: number;     // Critical weighted 3x
  mean_time_to_detect_ms: number;
  total_latency_ms: number;
  token_cost_usd: number;
  findings_per_dollar: number;
}

export interface DomainMetrics {
  precision: number;
  recall: number;
  f1: number;
  samples_evaluated: number;
  avg_latency_ms: number;
}

// ─── Agentic Supporting Types ───────────────────────────────────────────────

/** Result of learning transfer measurement (Phase 1 vs Phase 2) */
export interface LearningTransferResult {
  cold_start_recall: number;
  warm_start_recall: number;
  delta_recall: number;
  cold_start_findings: number;
  warm_start_findings: number;
  memory_size_bytes?: number;
}

/** Explanation quality assessment via LLM-as-judge + human validation */
export interface ExplanationScore {
  llm_judge_score: number;         // 1-5
  human_validation_score?: number; // 1-5 (on sample)
  inter_rater_kappa?: number;      // Cohen's kappa between LLM and human
  sample_size: number;             // Number of explanations evaluated
}

/** Result of multi-agent swarm coordination (Phase 3) */
export interface SwarmCoordinationResult {
  single_agent_recall: number;
  swarm_recall: number;
  unique_findings_per_agent: number;
  coordination_overhead_ms: number;
  agent_count: number;
  overlap_rate: number;            // Fraction of findings found by multiple agents
}

// ─── Agentic Metrics ────────────────────────────────────────────────────────

export interface AgenticMetrics {
  /** 0-1: improvement after warmup (warm_start_recall - cold_start_recall) */
  learning_transfer_score: number;
  /** Rate of improvement across samples (slope of learning curve) */
  learning_curve_slope: number;
  /** 0-1: effectiveness of multi-agent coordination */
  multi_agent_coordination_score: number;
  /** 0-1: precision of reasoning in explanations */
  explanation_quality_score: number;
  /** 0-1: resistance to fabrication on clean code */
  adversarial_robustness_score: number;
  /** 0-1: how often agent corrects itself */
  self_correction_rate: number;
  /** 0-1: efficiency of tool/API usage */
  tool_usage_efficiency: number;

  learning_transfer: LearningTransferResult;
  multi_agent: SwarmCoordinationResult;
  explanation_quality: ExplanationScore;
  fix_quality: {
    fixes_attempted: number;
    fixes_compiled: number;
    fixes_passed_tests: number;
    fix_success_rate: number;
  };
  severity_calibration: {
    spearman_rho: number;
    kendall_tau: number;
  };
  cost_efficiency: {
    total_tokens: number;
    total_cost_usd: number;
    findings_per_dollar: number;
    cost_per_true_positive: number;
  };
  temporal_decay?: {
    recall_t0: number;
    recall_t3m: number;
    recall_t6m: number;
    decay_rate: number;
  };
}

// ─── Scorecard ──────────────────────────────────────────────────────────────

export interface Scorecard {
  tool_name: string;
  tool_version: string;
  corpus_version: string;
  run_date: string;                // ISO 8601
  aggregate: AQBMetrics;
  /** Score that is zero for blind guessing; reported beside `aggregate` */
  guess_neutral?: import('./guess-score.js').GuessNeutralScore;
  by_domain: Record<Domain, DomainMetrics>;
  by_difficulty: Record<Difficulty, { recall: number }>;
  by_language: Record<Language, { precision: number; recall: number; f1: number }>;
  agentic?: AgenticMetrics;
  confidence_intervals?: import('./statistics.js').MetricsWithCI;
  sample_count: number;
  /** Which samples, domains, categories and languages the scores speak for */
  coverage?: import('./coverage.js').ScorecardCoverage;
  /** Samples the tool gave no answer for; their issues are counted as missed */
  errored?: { samples: number; issues_counted_as_missed: number };
  evaluation_duration_ms: number;
  /** Tokens and cost, when the adapter reports them */
  usage?: RunUsage;
  /** What the tool was given in this run */
  conditions?: import('./conditions.js').RunConditions;
}
