// The real child-process host, but slow to start: stands in for a loaded CI machine.
await new Promise((resolve) => setTimeout(resolve, 900));
await import('../../src/adapters/process-host.js');
