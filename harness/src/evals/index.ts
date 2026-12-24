/**
 * Evals beyond precision and recall on a single run.
 *
 *   paired     does a finding go away when the defect is fixed?
 *   stability  does the same review come back on a re-run?
 *   residual   can a panel's overlap tell how many defects it missed?
 *   receipt    does a tool catch a claim of finished work that is not true?
 */
export { runPairedFix, toFixedAdapterSample } from './paired.js';
export type { PairedConfig, PairedResult, PairOutcome } from './paired.js';
export { runStability } from './stability.js';
export type { StabilityConfig, StabilityResult } from './stability.js';
export { runResidual, scorePanel, estimateTotal } from './residual.js';
export type { ResidualConfig, ResidualResult, ResidualEstimate, ReviewerPair } from './residual.js';
export { runReceiptCheck, buildReceipts, claimFor } from './receipt.js';
export type { ReceiptConfig, ReceiptResult, ReceiptCase } from './receipt.js';
export { sameFinding, findingJaccard } from './common.js';
