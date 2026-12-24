/**
 * Blind-guesser control adapter.
 *
 * Reports one random issue type per sample without reading the code, over a
 * whole file by default (the stronger of the two blind strategies, so its
 * guess-neutral score is about zero) or on one random line. Deterministic for a
 * given seed and sample content. Run it next to a real tool to see what the
 * existing metrics give for no knowledge at all.
 */

import { blindGuess, seededRng, DEFAULT_GUESS_SEED } from '../guess-score.js';
import type { GuessStrategy } from '../guess-score.js';
import type { AdapterSample, AQBToolAdapter, DeclaredResources, Finding } from '../types.js';

export class BlindGuessAdapter implements AQBToolAdapter {
  name = 'blind';
  version = '1.0.0';

  constructor(
    private readonly seed: number = DEFAULT_GUESS_SEED,
    private readonly strategy: GuessStrategy = 'whole-file',
  ) {}

  declareResources(): DeclaredResources {
    return { tools: [], network: false, token_budget_per_sample: 0 };
  }

  async analyze(sample: AdapterSample): Promise<Finding[]> {
    // Seeded from what the sample holds, not its id, so ids may change freely.
    const key = sample.files.map((f) => `${f.path}\n${f.content}`).join('\n');
    const rng = seededRng(`${this.seed}:adapter:${key}`);
    // One guess per sample on a random file, the same draw the hit rate is measured on
    return [blindGuess(sample, rng, this.strategy)];
  }
}
