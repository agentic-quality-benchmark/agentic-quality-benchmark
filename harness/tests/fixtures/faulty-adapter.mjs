// An adapter that misbehaves on request. The first file's content picks the fault.
let calls = 0;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default {
  name: 'faulty',
  version: '1.2.3',
  declareResources() {
    return { tools: this.version === '1.2.3' ? [] : ['found-in-setup'], network: false };
  },
  async setup() {
    this.version = '1.2.4';
  },
  async analyze(sample) {
    const text = sample.files[0]?.content ?? '';
    if (text.includes('EXIT')) process.exit(7);
    if (text.includes('HANG')) for (;;) { /* never yields */ }
    if (text.includes('UNCAUGHT')) setTimeout(() => { throw new Error('thrown outside any promise'); }, 0);
    if (text.includes('UNCAUGHT')) await wait(1000);
    if (text.includes('TRANSIENT')) throw Object.assign(new Error('try me again'), { transient: true });
    if (text.includes('SLOW')) await wait(300);
    calls++;
    console.log('adapter chatter on stdout');
    return [{
      id: 'f1', domain: sample.domain, category: 'logic-error', severity: 'low', confidence: 0.5,
      location: { file: sample.files[0].path, line_start: 1, line_end: 1 }, description: `pid:${process.pid}`,
    }];
  },
  async verifyClaim() {
    return { verdict: 'cannot-verify' };
  },
  async resetMemory() {
    calls = 0;
  },
  getUsage: () => ({ total_tokens: calls * 10, cost_usd: calls * 0.01, served_models: ['model-x'] }),
};
