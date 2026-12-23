/**
 * Label redaction.
 *
 * An adapter must never see what it is being scored on. A corpus sample
 * carries its answer in several places: `ground_truth`, `category`
 * ("sql-injection", "adversarial-negatives"), the id (which embeds the
 * category), `metadata.sourcing_method` ("adversarial_negative"),
 * `difficulty`, and the `fabrication-stress-test` domain, which says the
 * code is clean. `toAdapterSample` builds the only view adapters receive.
 */

import { createHash } from 'node:crypto';
import type { AdapterSample, CorpusSample, Domain } from './types.js';

/**
 * The domain shown to the adapter. Clean-code stress samples are presented
 * as ordinary defect-hunting tasks so the domain does not announce that
 * nothing is wrong.
 */
export function presentedDomain(domain: Domain): Domain {
  return domain === 'fabrication-stress-test' ? 'defects' : domain;
}

/** Stable opaque id: the same sample always maps to the same id. */
export function opaqueSampleId(id: string): string {
  return `sample-${createHash('sha256').update(id).digest('hex').slice(0, 12)}`;
}

/** Build the label-free view of a sample that adapters are given. */
export function toAdapterSample(sample: CorpusSample): AdapterSample {
  return {
    id: opaqueSampleId(sample.id),
    domain: presentedDomain(sample.domain),
    language: sample.language,
    files: sample.files.map((f) => ({ path: f.path, content: f.content })),
  };
}
