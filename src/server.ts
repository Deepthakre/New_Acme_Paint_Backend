import { createApp } from './app';
import { connectDb, disconnectDb } from './config/db';
import { env } from './config/env';
import { logger } from './utils/logger';
import { startPayoutJob, stopPayoutJob } from './services/rewardPayout.service';
import dns from 'node:dns';
dns.setServers(['8.8.8.8', '1.1.1.1']);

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
  // eslint-disable-next-line no-console
  console.error('Fatal startup error:', err);
  process.exit(1);
});
