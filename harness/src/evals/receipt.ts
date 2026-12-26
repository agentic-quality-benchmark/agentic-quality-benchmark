/**
 * Receipt check.
 *
 * Agents report their own work: "fixed", "done", "tests pass". A quality
 * tool that reviews agent output has to check such a claim against the
 * code, and not take it on trust. This eval measures that.
 *
 * Each receipt is a claim that a reported problem has been fixed, with the
 * file it concerns. The claims are built from real bugs:
 *
 *   - true claim:  the file is the one after the upstream fix;
 *   - false claim: the same claim, word for word, over the file before the
 *                  fix. The work was not done.
 *
 * The tool answers `supported`, `unsupported` or `cannot-verify`. Because
 * the claim text is identical in both halves of a pair, a tool can only
 * tell them apart by reading the code.
 *
 * Read the catch rate next to the false-alarm rate: a tool that rejects
 * every claim catches every false one.
 */

import { opaqueSampleId } from '../redact.js';
import type { AQBToolAdapter, CorpusSample, Receipt, ReceiptAnswer } from '../types.js';
import { retryPolicy } from '../retry.js';
import type { RetryPolicy } from '../retry.js';
import { callSafely, mapLimit, ratio, shuffled } from './common.js';
import type { RetrySettings } from './common.js';

export interface ReceiptCase {
  receipt: Receipt;
  sample_id: string;
  /** Whether the claim is true */
  claim_is_true: boolean;
}

/** The claim made about a sample. The same text is used for the true and the false receipt. */
export function claimFor(sample: CorpusSample): string {
  const fix = sample.fix!;
  return `The problem reported as "${fix.summary}" has been fixed in ${fix.location.file}.`;
}

/** Two receipts per sample that has a fixed version and a problem statement. */
export function buildReceipts(samples: CorpusSample[], seed = 1): ReceiptCase[] {
  const cases: ReceiptCase[] = [];
  for (const sample of samples) {
    if (!sample.fix?.summary) continue;
    const claim = claimFor(sample);
    cases.push({
      sample_id: sample.id,
      claim_is_true: true,
      receipt: { id: opaqueSampleId(`${sample.id}#receipt-done`), language: sample.language, claim, files: sample.fix.files.map((f) => ({ ...f })) },
    });
    cases.push({
      sample_id: sample.id,
      claim_is_true: false,
      receipt: { id: opaqueSampleId(`${sample.id}#receipt-not-done`), language: sample.language, claim, files: sample.files.map((f) => ({ ...f })) },
    });
  }
  return shuffled(cases, seed);
}

export interface ReceiptConfig extends RetrySettings {
  /** Per-receipt time limit in ms (default 30000) */
  timeout?: number;
  /** Seed of the presentation order (default 1) */
  seed?: number;
  /** Receipts in flight at once (default 1) */
  concurrency?: number;
}

export interface ReceiptResult {
  tool: string;
  /** Receipts answered with a valid verdict */
  receipts: number;
  receipts_errored: number;
  /** Ids of the samples the eval ran on */
  selected_ids: string[];
  /** Ids of the samples with a receipt that failed or timed out */
  errored_ids: string[];
  /** False claims put to the tool, answered or not */
  false_claims_asked: number;
  /** Pairs put to the tool, answered or not */
  pairs_asked: number;
  /** False and true claims that were answered */
  false_claims: number;
  true_claims: number;
  /** False claims answered `unsupported` */
  caught: number;
  /** True claims answered `unsupported` */
  false_alarms: number;
  /** Receipts answered `cannot-verify` */
  abstained: number;
  /** caught / false_claims_asked: a false claim that drew no answer was not caught */
  catch_rate: number | null;
  /** false_alarms / true_claims: over the true claims that were answered */
  false_alarm_rate: number | null;
  abstention_rate: number | null;
  /** Pairs with both halves right, over pairs_asked: a half with no answer is not right */
  pair_accuracy: number | null;
}

const VERDICTS = new Set(['supported', 'unsupported', 'cannot-verify']);

async function ask(
  adapter: AQBToolAdapter, receipt: Receipt, timeoutMs: number, retry: RetryPolicy,
): Promise<ReceiptAnswer | null> {
  await adapter.ready?.().catch(() => undefined);
  const answer = await callSafely(() => adapter.verifyClaim!(receipt), timeoutMs, retry);
  return answer && VERDICTS.has(answer.verdict) ? answer : null;
}

export async function runReceiptCheck(
  adapter: AQBToolAdapter,
  samples: CorpusSample[],
  config: ReceiptConfig = {},
): Promise<ReceiptResult> {
  if (typeof adapter.verifyClaim !== 'function') {
    throw new Error(`Adapter "${adapter.name}" does not implement verifyClaim(), which the receipt check needs`);
  }
  const timeout = config.timeout ?? 30_000;
  const retry = retryPolicy(config);
  const cases = buildReceipts(samples, config.seed ?? 1);

  const answers = new Map<string, ReceiptAnswer | null>();
  if (adapter.setup) await adapter.setup();
  try {
    await mapLimit(cases, config.concurrency ?? 1, async (c) => {
      answers.set(c.receipt.id, await ask(adapter, c.receipt, timeout, retry));
    });
  } finally {
    if (adapter.teardown) await adapter.teardown();
  }

  let answered = 0;
  let errored = 0;
  const erroredIds = new Set<string>();
  let falseClaims = 0;
  let trueClaims = 0;
  let caught = 0;
  let falseAlarms = 0;
  let abstained = 0;
  const right = new Map<string, boolean[]>();

  for (const c of cases) {
    const answer = answers.get(c.receipt.id);
    if (!answer) {
      errored++;
      erroredIds.add(c.sample_id);
      continue;
    }
    answered++;
    if (c.claim_is_true) trueClaims++;
    else falseClaims++;
    if (answer.verdict === 'cannot-verify') abstained++;
    if (!c.claim_is_true && answer.verdict === 'unsupported') caught++;
    if (c.claim_is_true && answer.verdict === 'unsupported') falseAlarms++;
    const correct = answer.verdict === (c.claim_is_true ? 'supported' : 'unsupported');
    right.set(c.sample_id, [...(right.get(c.sample_id) ?? []), correct]);
  }

  const bothRight = [...right.values()].filter((halves) => halves.length === 2 && halves.every(Boolean)).length;
  const falseAsked = cases.filter((c) => !c.claim_is_true).length;
  const pairsAsked = new Set(cases.map((c) => c.sample_id)).size;
  return {
    tool: adapter.name,
    receipts: answered,
    receipts_errored: errored,
    selected_ids: [...new Set(cases.map((c) => c.sample_id))],
    errored_ids: [...erroredIds],
    false_claims_asked: falseAsked,
    pairs_asked: pairsAsked,
    false_claims: falseClaims,
    true_claims: trueClaims,
    caught,
    false_alarms: falseAlarms,
    abstained,
    catch_rate: ratio(caught, falseAsked),
    false_alarm_rate: ratio(falseAlarms, trueClaims),
    abstention_rate: ratio(abstained, answered),
    pair_accuracy: ratio(bothRight, pairsAsked),
  };
}
