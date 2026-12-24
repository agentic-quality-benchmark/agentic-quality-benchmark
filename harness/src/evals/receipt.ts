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
import { mapLimit, ratio, shuffled } from './common.js';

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

export interface ReceiptConfig {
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
  /** Ids of the samples left out of the score because a call failed or timed out */
  errored_ids: string[];
  false_claims: number;
  true_claims: number;
  /** False claims answered `unsupported` */
  caught: number;
  /** True claims answered `unsupported` */
  false_alarms: number;
  /** Receipts answered `cannot-verify` */
  abstained: number;
  catch_rate: number | null;
  false_alarm_rate: number | null;
  abstention_rate: number | null;
  /** Pairs with both halves answered and both right, over pairs with both halves answered */
  pair_accuracy: number | null;
}

const VERDICTS = new Set(['supported', 'unsupported', 'cannot-verify']);

async function ask(adapter: AQBToolAdapter, receipt: Receipt, timeoutMs: number): Promise<ReceiptAnswer | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      adapter.verifyClaim!(receipt),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      }),
    ]);
    return answer && VERDICTS.has(answer.verdict) ? answer : null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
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
  const cases = buildReceipts(samples, config.seed ?? 1);

  const answers = new Map<string, ReceiptAnswer | null>();
  if (adapter.setup) await adapter.setup();
  try {
    await mapLimit(cases, config.concurrency ?? 1, async (c) => {
      answers.set(c.receipt.id, await ask(adapter, c.receipt, timeout));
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

  const complete = [...right.values()].filter((halves) => halves.length === 2);
  return {
    tool: adapter.name,
    receipts: answered,
    receipts_errored: errored,
    selected_ids: [...new Set(cases.map((c) => c.sample_id))],
    errored_ids: [...erroredIds],
    false_claims: falseClaims,
    true_claims: trueClaims,
    caught,
    false_alarms: falseAlarms,
    abstained,
    catch_rate: ratio(caught, falseClaims),
    false_alarm_rate: ratio(falseAlarms, trueClaims),
    abstention_rate: ratio(abstained, answered),
    pair_accuracy: ratio(complete.filter((halves) => halves.every(Boolean)).length, complete.length),
  };
}
