import { AsyncLocalStorage } from 'node:async_hooks';

export interface PrismaQueryTiming {
  model?: string;
  action: string;
  durationMs: number;
}

export interface RequestTimingStore {
  startNs: bigint;
  authMs: number;
  redisMs: number;
  redisCount: number;
  prismaMs: number;
  prismaCount: number;
  queries: PrismaQueryTiming[];
  rankingMs: number;
  serializationMs: number;
}

const storage = new AsyncLocalStorage<RequestTimingStore>();

export function createTimingStore(): RequestTimingStore {
  return {
    startNs: process.hrtime.bigint(),
    authMs: 0,
    redisMs: 0,
    redisCount: 0,
    prismaMs: 0,
    prismaCount: 0,
    queries: [],
    rankingMs: 0,
    serializationMs: 0,
  };
}

export function runWithRequestTiming<T>(fn: () => T): T {
  return storage.run(createTimingStore(), fn);
}

export function getTimingStore(): RequestTimingStore | undefined {
  return storage.getStore();
}

export function recordAuthTiming(durationMs: number): void {
  const store = storage.getStore();
  if (store) {
    store.authMs += durationMs;
  }
}

export function recordRedisTiming(durationMs: number): void {
  const store = storage.getStore();
  if (store) {
    store.redisMs += durationMs;
    store.redisCount += 1;
  }
}

export function recordPrismaTiming(entry: PrismaQueryTiming): void {
  const store = storage.getStore();
  if (store) {
    store.prismaMs += entry.durationMs;
    store.prismaCount += 1;
    if (store.queries.length < 50) {
      store.queries.push(entry);
    }
  }
}

export function recordRankingTiming(durationMs: number): void {
  const store = storage.getStore();
  if (store) {
    store.rankingMs += durationMs;
  }
}

export function recordSerializationTiming(durationMs: number): void {
  const store = storage.getStore();
  if (store) {
    store.serializationMs += durationMs;
  }
}

export function measureSync<T>(
  recorder: (durationMs: number) => void,
  fn: () => T,
): T {
  const start = process.hrtime.bigint();
  try {
    return fn();
  } finally {
    const ms = Number(process.hrtime.bigint() - start) / 1_000_000;
    recorder(ms);
  }
}

export async function measureAsync<T>(
  recorder: (durationMs: number) => void,
  fn: () => Promise<T>,
): Promise<T> {
  const start = process.hrtime.bigint();
  try {
    return await fn();
  } finally {
    const ms = Number(process.hrtime.bigint() - start) / 1_000_000;
    recorder(ms);
  }
}

export function formatServerTimingHeader(
  store: RequestTimingStore | undefined,
  appDurationMs: number,
): string {
  if (!store) {
    return `app;dur=${appDurationMs.toFixed(1)}`;
  }
  const parts = [
    `auth;dur=${store.authMs.toFixed(1)}`,
    `redis;dur=${store.redisMs.toFixed(1)};desc="n=${store.redisCount}"`,
    `db;dur=${store.prismaMs.toFixed(1)};desc="n=${store.prismaCount}"`,
    `ranking;dur=${store.rankingMs.toFixed(1)}`,
    `serialize;dur=${store.serializationMs.toFixed(1)}`,
    `app;dur=${appDurationMs.toFixed(1)}`,
  ];
  return parts.join(', ');
}
