export const config = {
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://finlego:finlego_dev@localhost:5432/ledger',
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  kafkaBrokers: (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(','),
  postingEngineUrl: process.env.POSTING_ENGINE_URL ?? 'http://localhost:8080',
  temporalAddress: process.env.TEMPORAL_ADDRESS ?? 'localhost:7233',
  workflowTaskQueue: process.env.WORKFLOW_TASK_QUEUE ?? 'finlego-workflows',
  httpPort: parseInt(process.env.PORT ?? process.env.HTTP_PORT ?? '3001', 10),
  demoTenantId: '00000000-0000-0000-0000-000000000001',
};
