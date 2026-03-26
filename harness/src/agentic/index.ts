/**
 * AQB Agentic Evaluation Module
 *
 * Exports for the agentic evaluation protocol defined in ADR-007.
 * Phase 1: Cold Start baseline evaluation.
 * Phase 2: Learning Transfer measurement.
 * Phase 4: Adversarial Robustness (fabrication stress test).
 */

export {
  runPhase1,
  scoreExplanation,
} from './phase1.js';

export type {
  Phase1Config,
  Phase1Result,
  PerSampleScore,
  ColdStartMetrics,
} from './phase1.js';

export {
  runPhase2,
} from './phase2.js';

export type {
  Phase2Config,
  Phase2Result,
  WarmStartResult,
  LearningCurvePoint,
} from './phase2.js';

export {
  runPhase4,
} from './phase4.js';

export type {
  Phase4Config,
  Phase4Result,
} from './phase4.js';
