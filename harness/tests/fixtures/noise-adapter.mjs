// A deliberately bad adapter used by the CLI tests: one finding on line 1 of every sample.
export default class NoiseAdapter {
  name = 'fixture-noise';
  version = '0.0.1';
  async analyze(sample) {
    return [{
      id: `${sample.id}-1`,
      domain: sample.domain,
      category: 'code-smell',
      severity: 'low',
      confidence: 0.5,
      location: { file: sample.files[0].path, line_start: 1, line_end: 1 },
      description: 'noise',
    }];
  }
}
