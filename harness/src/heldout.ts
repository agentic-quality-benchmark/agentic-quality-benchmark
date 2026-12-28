/**
 * The held-out set: samples that are never published in the clear.
 *
 * A tool can be tuned, on purpose or through its training data, to the public
 * corpus. The held-out set is built the same way as the public samples but
 * from other material, and is kept as one sealed (encrypted) file. A tool
 * that scores well on the public corpus and clearly worse on the held-out set
 * has learned the public samples, not the job.
 *
 * - `sealHeldOut` packs samples into one AES-256-GCM encrypted file. The key
 *   is 32 random bytes that the maintainer keeps outside the repository.
 * - `commitmentOf` is the public record beside the sealed file: how many
 *   samples of what kind, and a hash of the plain content, so anyone holding
 *   the key later can show the set was not changed after results were seen.
 * - `heldOutGap` compares a public run with a held-out run.
 *
 * What this does not protect against: a tool under test is shown the held-out
 * files when it is run on them, and a tool backed by a hosted model sends
 * them to its provider. Every run spends some of the set's secrecy.
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';

import type { CorpusSample } from './types.js';

const MAGIC = Buffer.from('AQBHO1\n', 'ascii');
const IV_BYTES = 12;
const TAG_BYTES = 16;
export const KEY_BYTES = 32;

/** A new key, as the hex text kept in the key file. */
export function generateKey(): string {
  return randomBytes(KEY_BYTES).toString('hex');
}

export function parseKey(text: string): Buffer {
  const hex = text.trim();
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('held-out key must be 64 hex characters');
  return Buffer.from(hex, 'hex');
}

/** The samples as bytes that do not depend on the order they were given in. */
export function canonicalBundle(samples: CorpusSample[]): Buffer {
  const sorted = [...samples].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return Buffer.from(JSON.stringify(sorted), 'utf-8');
}

export function sealHeldOut(samples: CorpusSample[], key: Buffer): Buffer {
  if (key.length !== KEY_BYTES) throw new Error('held-out key has the wrong length');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(MAGIC);
  const body = Buffer.concat([cipher.update(gzipSync(canonicalBundle(samples))), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body]);
}

export function openHeldOut(sealed: Buffer, key: Buffer): CorpusSample[] {
  if (key.length !== KEY_BYTES) throw new Error('held-out key has the wrong length');
  if (sealed.length < MAGIC.length + IV_BYTES + TAG_BYTES || !sealed.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('not a sealed held-out file');
  }
  const iv = sealed.subarray(MAGIC.length, MAGIC.length + IV_BYTES);
  const tag = sealed.subarray(MAGIC.length + IV_BYTES, MAGIC.length + IV_BYTES + TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(MAGIC);
  decipher.setAuthTag(tag);
  let plain: Buffer;
  try {
    plain = Buffer.concat([decipher.update(sealed.subarray(MAGIC.length + IV_BYTES + TAG_BYTES)), decipher.final()]);
  } catch {
    throw new Error('could not open the held-out file: wrong key, or the file was changed');
  }
  return JSON.parse(gunzipSync(plain).toString('utf-8')) as CorpusSample[];
}

export interface HeldOutCommitment {
  format: 'aqb-held-out-1';
  samples: number;
  clean_samples: number;
  by_domain: Record<string, number>;
  by_language: Record<string, number>;
  /** SHA-256 of the plain samples in canonical form */
  content_sha256: string;
  /** SHA-256 of the sealed file */
  sealed_sha256: string;
  sealed_on: string;
}

function tally(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of [...values].sort()) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

export function commitmentOf(samples: CorpusSample[], sealed: Buffer, date: string): HeldOutCommitment {
  return {
    format: 'aqb-held-out-1',
    samples: samples.length,
    clean_samples: samples.filter((s) => s.ground_truth.issues.length === 0).length,
    by_domain: tally(samples.map((s) => s.domain)),
    by_language: tally(samples.map((s) => s.language)),
    content_sha256: createHash('sha256').update(canonicalBundle(samples)).digest('hex'),
    sealed_sha256: createHash('sha256').update(sealed).digest('hex'),
    sealed_on: date,
  };
}

/** Where the opened samples and the public record disagree; empty when they agree. */
export function checkCommitment(samples: CorpusSample[], sealed: Buffer, commitment: HeldOutCommitment): string[] {
  const now = commitmentOf(samples, sealed, commitment.sealed_on);
  const problems: string[] = [];
  if (now.sealed_sha256 !== commitment.sealed_sha256) problems.push('the sealed file is not the one the commitment was made for');
  if (now.content_sha256 !== commitment.content_sha256) problems.push('the samples are not the ones the commitment was made for');
  if (now.samples !== commitment.samples) problems.push(`${now.samples} samples, commitment says ${commitment.samples}`);
  return problems;
}

const fileHash = (content: string) => createHash('sha256').update(content).digest('hex');

/**
 * Held-out samples that are not really held out: the same upstream source, or
 * a file with the same content, is already in the public corpus.
 */
export function overlapWithPublic(heldOut: CorpusSample[], publicSamples: CorpusSample[]): string[] {
  const sources = new Set(publicSamples.filter((s) => s.metadata.source !== 'synthetic').map((s) => s.metadata.source));
  const contents = new Set(publicSamples.flatMap((s) => [...s.files, ...(s.fix?.files ?? [])]).map((f) => fileHash(f.content)));
  const problems: string[] = [];
  for (const sample of heldOut) {
    if (sources.has(sample.metadata.source)) problems.push(`${sample.id}: source ${sample.metadata.source} is in the public corpus`);
    else if (sample.files.some((f) => contents.has(fileHash(f.content)))) problems.push(`${sample.id}: a file with the same content is in the public corpus`);
  }
  return problems;
}

/**
 * Choose which candidates become the held-out set.
 *
 * Candidates that overlap the public corpus are dropped. The rest are put in
 * an order that depends on the key, and the first `limit` are taken, so the
 * choice can be repeated by the key's holder and guessed by nobody else.
 *
 * With `share`, the set is given the public corpus's mix instead: of each kind
 * of sample (domain, origin, clean or flawed) it takes at most `share` times
 * as many as the public corpus holds, and none of a kind the public corpus
 * lacks. A set with another mix scores differently for that reason alone.
 *
 * With `kept`, the choice adds to a set that already exists: a candidate that
 * overlaps a kept sample is dropped, and the kept samples count towards the
 * share of their kind. Only the added samples are returned.
 */
export function selectHeldOut(
  candidates: CorpusSample[], publicSamples: CorpusSample[], key: Buffer, limit?: number, share?: number,
  kept: CorpusSample[] = [],
): CorpusSample[] {
  const kind = (s: CorpusSample) => `${s.domain}|${s.metadata.source.split(':')[0]}|${s.ground_truth.issues.length === 0 ? 'clean' : 'flawed'}`;
  const room = new Map<string, number>();
  if (share !== undefined) {
    for (const s of publicSamples) room.set(kind(s), (room.get(kind(s)) ?? 0) + share);
    for (const s of kept) room.set(kind(s), (room.get(kind(s)) ?? 0) - 1);
  }
  const taken = new Set(kept.map((s) => s.id));
  const overlapping = new Set(
    overlapWithPublic(candidates, [...publicSamples, ...kept]).map((line) => line.slice(0, line.indexOf(':'))),
  );
  const rank = (s: CorpusSample) => createHmac('sha256', key).update(`select:${s.metadata.source}:${s.id}`).digest('hex');
  const ordered = candidates
    .filter((s) => !overlapping.has(s.id) && !taken.has(s.id))
    .map((s) => ({ s, r: rank(s) }))
    .sort((a, b) => (a.r < b.r ? -1 : a.r > b.r ? 1 : 0))
    .map(({ s }) => s)
    .filter((s) => {
      if (share === undefined) return true;
      const left = room.get(kind(s)) ?? 0;
      if (left < 1) return false;
      room.set(kind(s), left - 1);
      return true;
    });
  return limit === undefined ? ordered : ordered.slice(0, limit);
}

// ─── Public against held-out ────────────────────────────────────────────────

/** Counts one run contributes to the comparison. */
export interface RunCounts {
  /** Ground-truth issues found and missed */
  found: number;
  missed: number;
  /** Clean samples scored, and those the tool reported something on */
  clean: number;
  clean_flagged: number;
}

export interface GapLine {
  measure: 'recall' | 'fabrication rate';
  public: number;
  held_out: number;
  /** public minus held-out */
  difference: number;
  /** Two-sided p-value of a two-proportion z-test; null when either side has no cases */
  p_value: number | null;
  /** True when the public score is better and the difference is unlikely to be chance (p < 0.05) */
  public_better_beyond_chance: boolean;
}

/** Abramowitz-Stegun approximation of the standard normal CDF. */
function normalCdf(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989422804014327 * Math.exp((-z * z) / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? 1 - p : p;
}

function twoProportion(x1: number, n1: number, x2: number, n2: number): number | null {
  if (n1 === 0 || n2 === 0) return null;
  const pooled = (x1 + x2) / (n1 + n2);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / n1 + 1 / n2));
  if (se === 0) return 1;
  const z = (x1 / n1 - x2 / n2) / se;
  return 2 * (1 - normalCdf(Math.abs(z)));
}

/**
 * Compare a run on public samples with a run on the held-out set.
 *
 * A lower recall or a higher fabrication rate on held-out samples, beyond
 * what chance explains, says the public score overstates the tool. The test
 * treats issues and clean samples as independent, which they are not quite
 * (issues share samples), so the p-value is a guide, not a proof.
 */
export function heldOutGap(publicRun: RunCounts, heldOutRun: RunCounts): GapLine[] {
  const rate = (x: number, n: number) => (n === 0 ? 0 : x / n);
  const recallP = twoProportion(publicRun.found, publicRun.found + publicRun.missed, heldOutRun.found, heldOutRun.found + heldOutRun.missed);
  const fabP = twoProportion(publicRun.clean_flagged, publicRun.clean, heldOutRun.clean_flagged, heldOutRun.clean);
  const recall = { public: rate(publicRun.found, publicRun.found + publicRun.missed), held_out: rate(heldOutRun.found, heldOutRun.found + heldOutRun.missed) };
  const fab = { public: rate(publicRun.clean_flagged, publicRun.clean), held_out: rate(heldOutRun.clean_flagged, heldOutRun.clean) };
  return [
    {
      measure: 'recall', ...recall, difference: recall.public - recall.held_out, p_value: recallP,
      public_better_beyond_chance: recallP !== null && recallP < 0.05 && recall.public > recall.held_out,
    },
    {
      measure: 'fabrication rate', ...fab, difference: fab.public - fab.held_out, p_value: fabP,
      public_better_beyond_chance: fabP !== null && fabP < 0.05 && fab.public < fab.held_out,
    },
  ];
}
