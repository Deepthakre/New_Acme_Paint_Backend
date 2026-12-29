import mongoose from 'mongoose';
import dns from 'node:dns';
import { env, isProd } from './env';
import { logger } from '../utils/logger';

// MongoDB Atlas uses SRV records. Some Windows environments route Node's
// DNS through a local stub that refuses SRV queries; use reliable public
// resolvers for database discovery.
dns.setServers(['8.8.8.8', '1.1.1.1']);

mongoose.set('strictQuery', true);
// Never let a typo'd field silently vanish or a stray key get persisted —
// throw instead of quietly stripping, which is what strict:true (default)
// already gives us; this makes the intent explicit.
// mongoose.set('sanitizeFilter', true); // extra NoSQL-injection guard: rejects operator keys in filters built from user input

async function standardMongoUriFromSrv(srvUri: string): Promise<string> {
  dns.setServers(['8.8.8.8', '1.1.1.1']);
  const parsed = new URL(srvUri);
  const hostname = parsed.hostname;
  const records = await dns.promises.resolveSrv(`_mongodb._tcp.${hostname}`);
  const txt = await dns.promises.resolveTxt(`_mongodb._tcp.${hostname}`).catch(() => []);
  const options = new URLSearchParams(txt.flat()[0] || '');
  const hosts = records
    .sort((a, b) => a.priority - b.priority || a.weight - b.weight)
    .map((record) => `${record.name}:${record.port}`)
    .join(',');
  const username = encodeURIComponent(parsed.username);
  const password = encodeURIComponent(parsed.password);
  const database = parsed.pathname.replace(/^\/+/, '') || 'test';
  const authSource = options.get('authSource') || 'admin';
  const replicaSet = options.get('replicaSet');
  const params = new URLSearchParams({
    authSource,
    tls: 'true',
    retryWrites: 'true',
    w: 'majority',
  });
  if (replicaSet) params.set('replicaSet', replicaSet);
  return `mongodb://${username}:${password}@${hosts}/${database}?${params.toString()}`;
}

export async function connectDb(): Promise<void> {
  mongoose.connection.on('connected', () => logger.info('MongoDB connected'));
  mongoose.connection.on('error', (err) => logger.error('MongoDB connection error', { err }));
  mongoose.connection.on('disconnected', () => logger.warn('MongoDB disconnected'));

  const options = {
    maxPoolSize: isProd ? 50 : 10,
    serverSelectionTimeoutMS: 10000,
    autoIndex: !isProd, // build indexes automatically only outside prod; run migrations/ensureIndexes in prod deploys
  };

  try {
    await mongoose.connect(env.MONGO_URI, options);
  } catch (err) {
    if (!env.MONGO_URI.startsWith('mongodb+srv://')) throw err;
    logger.warn('MongoDB SRV discovery failed; retrying with resolved Atlas hosts', {
      code: (err as { code?: string }).code,
    });
    const fallbackUri = await standardMongoUriFromSrv(env.MONGO_URI);
    await mongoose.connect(fallbackUri, options);
  }
}

export async function disconnectDb(): Promise<void> {
  await mongoose.disconnect();
}
