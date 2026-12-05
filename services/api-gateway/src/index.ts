import express from 'express';
import cors from 'cors';
import { config } from './config.js';
import { createPool } from './db.js';
import { PostingClient } from './posting-client.js';
import { ReconciliationEngine } from './reconciliation/engine.js';
import { registerRoutes } from './routes.js';
import { Connection, WorkflowClient } from '@temporalio/client';
import { AiService } from './ai.js';

async function main() {
  const pool = createPool(config.databaseUrl);
  const posting = new PostingClient(config.postingEngineUrl);
  const reconciliation = new ReconciliationEngine(pool, posting);
  const ai = new AiService(pool);

  let workflowClient: WorkflowClient | null = null;
  if (config.temporalAddress && config.temporalAddress !== 'disabled') {
    try {
      const connection = await Connection.connect({ address: config.temporalAddress });
      workflowClient = new WorkflowClient({ connection });
    } catch (err) {
      console.warn('temporal unavailable, workflow endpoints disabled:', err instanceof Error ? err.message : err);
    }
  }

  const app = express();
  app.use(cors());
  app.use(express.json());

  registerRoutes(app, { pool, posting, reconciliation, workflowClient, ai });

  app.listen(config.httpPort, () => {
    console.log(`api-gateway listening on :${config.httpPort}`);
  });
}

main().catch((err) => {
  console.error('fatal:', err);
  process.exit(1);
});
