import { Worker, NativeConnection } from '@temporalio/worker';
import { config } from '../config.js';

async function run() {
  const connection = await NativeConnection.connect({
    address: config.temporalAddress,
  });

  const worker = await Worker.create({
    connection,
    workflowsPath: new URL('./definitions.js', import.meta.url).pathname,
    activities: {
      placeHold: async (input: any) => (await import('./activities.js')).placeHold(input),
      releaseHold: async (input: any) => (await import('./activities.js')).releaseHold(input),
      captureHold: async (input: any) => (await import('./activities.js')).captureHold(input),
      postSettlement: async (input: any) => (await import('./activities.js')).postSettlement(input),
      executeExternalPayout: async (input: any) => (await import('./activities.js')).executeExternalPayout(input),
      recordExternalReference: async (input: any) => (await import('./activities.js')).recordExternalReference(input),
      runReconciliation: async (input: any) => (await import('./activities.js')).runReconciliation(input),
    },
    taskQueue: config.workflowTaskQueue,
  });
  await worker.run();
}

run().catch((err) => {
  console.error('worker failed:', err);
  process.exit(1);
});
