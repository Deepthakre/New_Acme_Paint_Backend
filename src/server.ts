import { createApp } from './app';
import { connectDb, disconnectDb } from './config/db';
import { env } from './config/env';
import { logger } from './utils/logger';
import { startPayoutJob, stopPayoutJob } from './services/rewardPayout.service';

async function main() {
  await connectDb();
  const app = createApp();

  const server = app.listen(env.PORT, () => {
    logger.info(`🚀 TrackPaint API listening on port ${env.PORT} [${env.NODE_ENV}]`);
  });
  startPayoutJob(); // automatic UPI payouts: retries unfinished ones + checks missed webhooks

  const shutdown = async (signal: string) => {
    logger.info(`${signal} received. Shutting down gracefully...`);
    stopPayoutJob();
    server.close(async () => {
      await disconnectDb();
      process.exit(0);
    });
    // Force-exit if graceful shutdown hangs.
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled promise rejection', { reason });
  });
  process.on('uncaughtException', (err) => {
    logger.error('Uncaught exception — exiting', { err });
    process.exit(1);
  });
}

main().catch((err) => {
  logger.error('Fatal startup error', {
    message: err instanceof Error ? err.message : String(err),
    code: (err as { code?: string }).code,
  });
  process.exit(1);
});
