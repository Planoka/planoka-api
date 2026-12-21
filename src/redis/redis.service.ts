import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { recordRedisTiming } from '../common/timing/request-timing';

const RELEASE_LOCK_SCRIPT = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
  end
  return 0
`;
const RENEW_LOCK_SCRIPT = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('PEXPIRE', KEYS[1], ARGV[2])
  end
  return 0
`;

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private client: Redis | null = null;
  private connectionErrorLogged = false;
  private readonly adminQueueKey = 'queue:admin:database';
  private readonly adminQueueLeaseMs = 60_000;
  private readonly inflightLoads = new Map<string, Promise<unknown>>();

  constructor(private configService: ConfigService) {}

  onModuleInit() {
    const redisUrl =
      this.configService.get<string>('REDIS_URL') || 'redis://localhost:6379';
    let parsedUrl: URL;

    try {
      parsedUrl = new URL(redisUrl);
    } catch {
      this.logger.error(
        'REDIS_URL invalide. Redis est désactivé ; le cache ne sera pas utilisé.',
      );
      return;
    }

    if (
      !['redis:', 'rediss:'].includes(parsedUrl.protocol) ||
      !parsedUrl.hostname
    ) {
      this.logger.error(
        'REDIS_URL doit être une URL Redis TCP (redis:// ou rediss://), pas une URL REST HTTPS. Redis est désactivé.',
      );
      return;
    }

    this.client = new Redis(redisUrl, {
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
    });
    this.client.on('error', (error: Error) => {
      if (!this.connectionErrorLogged) {
        this.logger.warn(
          `Redis indisponible ; utilisation sans cache : ${error.message}`,
        );
        this.connectionErrorLogged = true;
      }
    });
    this.client.on('ready', () => {
      this.connectionErrorLogged = false;
      this.logger.log('Connexion Redis établie');
    });
  }

  onModuleDestroy() {
    this.client?.disconnect();
  }

  async runAdminDatabaseQueue<T>(operation: () => Promise<T>): Promise<T> {
    const client = this.client;
    if (!client) {
      throw new ServiceUnavailableException(
        'La file partagée des requêtes admin est indisponible.',
      );
    }

    const token = randomUUID();
    const waitDeadline = Date.now() + 30_000;
    let acquired = false;

    while (!acquired) {
      try {
        acquired =
          (await client.set(
            this.adminQueueKey,
            token,
            'PX',
            this.adminQueueLeaseMs,
            'NX',
          )) === 'OK';
      } catch (error) {
        this.logOperationFailure('acquisition de la file admin', error);
        throw new ServiceUnavailableException(
          'Impossible de coordonner les requêtes admin.',
        );
      }

      if (acquired) break;
      if (Date.now() >= waitDeadline) {
        throw new ServiceUnavailableException(
          'La file des requêtes admin est saturée. Réessayez dans quelques instants.',
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
    }

    let lockLost = false;
    let heartbeat: ReturnType<typeof setTimeout>;
    const renewLock = async () => {
      try {
        const renewed = await client.eval(
          RENEW_LOCK_SCRIPT,
          1,
          this.adminQueueKey,
          token,
          String(this.adminQueueLeaseMs),
        );
        if (Number(renewed) !== 1) lockLost = true;
      } catch (error) {
        lockLost = true;
        this.logOperationFailure('renouvellement de la file admin', error);
      }

      if (!lockLost) {
        heartbeat = setTimeout(
          () => void renewLock(),
          Math.floor(this.adminQueueLeaseMs / 3),
        );
      }
    };
    heartbeat = setTimeout(
      () => void renewLock(),
      Math.floor(this.adminQueueLeaseMs / 3),
    );

    let result!: T;
    let operationError: unknown;
    let operationFailed = false;
    try {
      result = await operation();
      if (lockLost) {
        throw new ServiceUnavailableException(
          'La coordination des requêtes admin a été interrompue.',
        );
      }
    } catch (error) {
      operationFailed = true;
      operationError = error;
    }

    clearTimeout(heartbeat);
    let releaseFailed = false;
    try {
      await client.eval(RELEASE_LOCK_SCRIPT, 1, this.adminQueueKey, token);
    } catch (error) {
      releaseFailed = true;
      this.logOperationFailure('libération de la file admin', error);
    }

    if (operationFailed) throw operationError;
    if (releaseFailed) {
      throw new ServiceUnavailableException(
        'Impossible de libérer la file des requêtes admin.',
      );
    }
    return result;
  }

  async getOrSet<T>(
    key: string,
    ttlSeconds: number,
    loader: () => Promise<T>,
  ): Promise<T> {
    const cached = await this.get(key);
    if (cached !== null && cached !== undefined) {
      return cached as T;
    }

    const existing = this.inflightLoads.get(key);
    if (existing) {
      return existing as Promise<T>;
    }

    const promise = (async () => {
      const value = await loader();
      if (value !== null && value !== undefined) {
        await this.set(key, value, ttlSeconds);
      }
      return value;
    })().finally(() => {
      this.inflightLoads.delete(key);
    });

    this.inflightLoads.set(key, promise);
    return promise;
  }

  /**
   * Récupère une valeur du cache et la désérialise
   */
  async get(key: string): Promise<any> {
    if (!this.client) return null;
    const startNs = process.hrtime.bigint();
    try {
      const data = await this.client.get(key);
      if (!data) return null;

      try {
        return JSON.parse(data);
      } catch {
        this.logger.warn(
          `Valeur Redis invalide pour la clé "${key}" ; le cache sera ignoré.`,
        );
        return null;
      }
    } catch (error) {
      this.logOperationFailure('lecture', error);
      return null;
    } finally {
      recordRedisTiming(Number(process.hrtime.bigint() - startNs) / 1_000_000);
    }
  }

  /**
   * Stocke une valeur dans le cache avec un TTL optionnel (en secondes)
   */
  async set(key: string, value: any, ttlSeconds?: number): Promise<void> {
    if (!this.client) return;
    const startNs = process.hrtime.bigint();
    const stringValue = JSON.stringify(value);
    try {
      if (ttlSeconds) {
        await this.client.set(key, stringValue, 'EX', ttlSeconds);
      } else {
        await this.client.set(key, stringValue);
      }
    } catch (error) {
      this.logOperationFailure('écriture', error);
    } finally {
      recordRedisTiming(Number(process.hrtime.bigint() - startNs) / 1_000_000);
    }
  }

  /**
   * Supprime une clé du cache
   */
  async del(key: string): Promise<void> {
    if (!this.client) return;
    const startNs = process.hrtime.bigint();
    try {
      await this.client.del(key);
    } catch (error) {
      this.logOperationFailure('suppression', error);
    } finally {
      recordRedisTiming(Number(process.hrtime.bigint() - startNs) / 1_000_000);
    }
  }

  async incrementWithTtl(
    key: string,
    ttlSeconds: number,
  ): Promise<number | null> {
    if (!this.client) return null;
    const startNs = process.hrtime.bigint();
    try {
      const count = await this.client.incr(key);
      if (count === 1 && ttlSeconds > 0) {
        await this.client.expire(key, ttlSeconds);
      }
      return count;
    } catch (error) {
      this.logOperationFailure('incrément atomique', error);
      return null;
    } finally {
      recordRedisTiming(Number(process.hrtime.bigint() - startNs) / 1_000_000);
    }
  }

  async getSetMembers(key: string): Promise<string[]> {
    if (!this.client) return [];
    const startNs = process.hrtime.bigint();
    try {
      return await this.client.smembers(key);
    } catch (error) {
      this.logOperationFailure('lecture du set', error);
      return [];
    } finally {
      recordRedisTiming(Number(process.hrtime.bigint() - startNs) / 1_000_000);
    }
  }

  async addToSet(
    key: string,
    values: string[],
    ttlSeconds: number,
  ): Promise<void> {
    if (!this.client || values.length === 0) return;
    const startNs = process.hrtime.bigint();
    try {
      await this.client.sadd(key, ...values);
      await this.client.expire(key, ttlSeconds);
    } catch (error) {
      this.logOperationFailure('écriture du set', error);
    } finally {
      recordRedisTiming(Number(process.hrtime.bigint() - startNs) / 1_000_000);
    }
  }

  async getFeedRevision(): Promise<number> {
    const revision = await this.get('feed:revision');
    return typeof revision === 'number' && Number.isSafeInteger(revision)
      ? revision
      : 0;
  }

  async bumpFeedRevision(): Promise<number> {
    if (!this.client) return 0;
    try {
      return await this.client.incr('feed:revision');
    } catch (error) {
      this.logOperationFailure('incrément de révision du feed', error);
      return this.getFeedRevision();
    }
  }

  /**
   * Recherche des clés correspondant à un pattern (ex: 'feed:*')
   */
  async keys(pattern: string): Promise<string[]> {
    if (!this.client) return [];

    try {
      return await this.client.keys(pattern);
    } catch (error) {
      this.logOperationFailure('recherche de clés', error);
      return [];
    }
  }

  async recordUserActivity(userId: string): Promise<void> {
    if (!this.client || !userId) return;
    const now = Date.now();
    const dayKey = `admin:daily_active:${new Date(now).toISOString().slice(0, 10)}`;
    const cutoff = now - 10 * 60 * 1000;
    const cutoff24h = now - 24 * 60 * 60 * 1000;
    try {
      await Promise.all([
        this.client.zadd('admin:active_users', now, userId),
        this.client.zremrangebyscore('admin:active_users', '-inf', cutoff),
        this.client.zadd('feed:active_24h', now, userId),
        this.client.zremrangebyscore('feed:active_24h', '-inf', cutoff24h),
        this.client.sadd(dayKey, userId),
        this.client.expire(dayKey, 10 * 86400),
      ]);
    } catch (error) {
      this.logOperationFailure('enregistrement activité utilisateur', error);
    }
  }

  async getActiveUsers24h(limit = 200): Promise<string[]> {
    if (!this.client) return [];
    const cutoff24h = Date.now() - 24 * 60 * 60 * 1000;
    try {
      return await this.client.zrevrangebyscore(
        'feed:active_24h',
        '+inf',
        cutoff24h,
        'LIMIT',
        0,
        limit,
      );
    } catch (error) {
      this.logOperationFailure('lecture utilisateurs actifs 24h', error);
      return [];
    }
  }

  async invalidateUserFeedSnapshot(userId: string): Promise<void> {
    if (!this.client || !userId) return;
    try {
      await Promise.all([
        this.client.del(`feed:snapshot:v1:${userId}`),
        this.client.del(`reels:snapshot:v1:${userId}`),
      ]);
    } catch (error) {
      this.logOperationFailure('invalidation snapshot feed', error);
    }
  }

  async getActiveUserIds(windowMs = 10 * 60 * 1000): Promise<string[]> {
    if (!this.client) return [];
    const cutoff = Date.now() - windowMs;
    try {
      return await this.client.zrangebyscore(
        'admin:active_users',
        cutoff,
        '+inf',
      );
    } catch (error) {
      this.logOperationFailure('lecture utilisateurs actifs', error);
      return [];
    }
  }

  async getDailyActiveUserIds(dateKey: string): Promise<string[]> {
    return this.getSetMembers(`admin:daily_active:${dateKey}`);
  }

  async pushAdminAuditLog(entry: {
    id: string;
    action: string;
    targetType: string;
    targetId?: string;
    details?: string;
    adminId?: string;
    adminEmail?: string;
    createdAt: string;
  }): Promise<void> {
    if (!this.client) return;
    try {
      await this.client.lpush('admin:audit_logs', JSON.stringify(entry));
      await this.client.ltrim('admin:audit_logs', 0, 199);
    } catch (error) {
      this.logOperationFailure('écriture journal admin', error);
    }
  }

  async getAdminAuditLogs(limit = 50): Promise<
    Array<{
      id: string;
      action: string;
      targetType: string;
      targetId?: string;
      details?: string;
      adminId?: string;
      adminEmail?: string;
      createdAt: string;
    }>
  > {
    if (!this.client) return [];
    try {
      const raw = await this.client.lrange(
        'admin:audit_logs',
        0,
        Math.max(0, limit - 1),
      );
      return raw.flatMap((item) => {
        try {
          return [JSON.parse(item)];
        } catch {
          return [];
        }
      });
    } catch (error) {
      this.logOperationFailure('lecture journal admin', error);
      return [];
    }
  }

  async pushUserNotification<T>(
    userId: string,
    notification: T,
    maxItems = 100,
  ): Promise<void> {
    if (!this.client || !userId) return;
    const key = `notifications:user:${userId}`;
    try {
      await this.client.lpush(key, JSON.stringify(notification));
      await this.client.ltrim(key, 0, maxItems - 1);
      await this.client.expire(key, 60 * 86400);
    } catch (error) {
      this.logOperationFailure('écriture notification utilisateur', error);
    }
  }

  async getUserNotifications<T>(userId: string): Promise<T[]> {
    if (!this.client || !userId) return [];
    const key = `notifications:user:${userId}`;
    try {
      const raw = await this.client.lrange(key, 0, 99);
      return raw.flatMap((item) => {
        try {
          return [JSON.parse(item) as T];
        } catch {
          return [];
        }
      });
    } catch (error) {
      this.logOperationFailure('lecture notifications utilisateur', error);
      return [];
    }
  }

  async replaceUserNotifications<T>(userId: string, items: T[]): Promise<void> {
    if (!this.client || !userId) return;
    const key = `notifications:user:${userId}`;
    try {
      await this.client.del(key);
      if (items.length > 0) {
        const serialized = items.map((item) => JSON.stringify(item));
        await this.client.rpush(key, ...serialized);
        await this.client.expire(key, 60 * 86400);
      }
    } catch (error) {
      this.logOperationFailure('mise à jour notifications utilisateur', error);
    }
  }

  async saveWebPushSubscription(
    userId: string,
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
  ): Promise<void> {
    if (!this.client || !userId || !subscription.endpoint) return;
    const key = `push:web:user:${userId}`;
    try {
      await this.client.hset(
        key,
        subscription.endpoint,
        JSON.stringify(subscription),
      );
      await this.client.expire(key, 90 * 86400);
    } catch (error) {
      this.logOperationFailure('enregistrement abonnement web push', error);
    }
  }

  async getWebPushSubscriptions(
    userId: string,
  ): Promise<
    Array<{ endpoint: string; keys: { p256dh: string; auth: string } }>
  > {
    if (!this.client || !userId) return [];
    const key = `push:web:user:${userId}`;
    try {
      const map = await this.client.hgetall(key);
      return Object.values(map).flatMap((raw) => {
        try {
          const parsed = JSON.parse(raw) as {
            endpoint?: string;
            keys?: { p256dh?: string; auth?: string };
          };
          if (parsed?.endpoint && parsed.keys?.p256dh && parsed.keys?.auth) {
            return [
              {
                endpoint: parsed.endpoint,
                keys: { p256dh: parsed.keys.p256dh, auth: parsed.keys.auth },
              },
            ];
          }
          return [];
        } catch {
          return [];
        }
      });
    } catch (error) {
      this.logOperationFailure('lecture abonnements web push', error);
      return [];
    }
  }

  async removeWebPushSubscription(
    userId: string,
    endpoint: string,
  ): Promise<void> {
    if (!this.client || !userId || !endpoint) return;
    const key = `push:web:user:${userId}`;
    try {
      await this.client.hdel(key, endpoint);
    } catch (error) {
      this.logOperationFailure('suppression abonnement web push', error);
    }
  }

  private logOperationFailure(operation: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.logger.warn(
      `Échec de ${operation} Redis ; opération ignorée : ${message}`,
    );
  }
}
