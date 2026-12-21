import { Injectable, OnModuleDestroy, Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { recordPrismaTiming } from '../common/timing/request-timing';

const globalForPrisma = globalThis as unknown as {
  __planokaPrisma?: PrismaService;
};

export function buildPooledDatabaseUrl(rawUrl?: string): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    const isPooler =
      parsed.hostname.includes('pooler.supabase.com') ||
      parsed.port === '6543' ||
      process.env.VERCEL === '1';
    if (isPooler) {
      if (!parsed.searchParams.has('pgbouncer')) {
        parsed.searchParams.set('pgbouncer', 'true');
      }
      if (!parsed.searchParams.has('connection_limit')) {
        parsed.searchParams.set('connection_limit', '1');
      }
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

function createPooledPrismaOptions() {
  const isDev = process.env.NODE_ENV === 'development';
  const runtimeUrl = buildPooledDatabaseUrl(process.env.DATABASE_URL);
  return {
    ...(runtimeUrl ? { datasources: { db: { url: runtimeUrl } } } : {}),
    log: isDev
      ? ([
          { emit: 'event', level: 'query' },
          { emit: 'stdout', level: 'error' },
          { emit: 'stdout', level: 'warn' },
        ] as const)
      : (['error'] as const),
  };
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);
  private devQueryCount = 0;

  constructor() {
    if (globalForPrisma.__planokaPrisma) {
      return globalForPrisma.__planokaPrisma;
    }

    super(createPooledPrismaOptions() as never);
    globalForPrisma.__planokaPrisma = this;

    this.$use(async (params, next) => {
      const startNs = process.hrtime.bigint();
      try {
        return await next(params);
      } finally {
        const durationMs =
          Number(process.hrtime.bigint() - startNs) / 1_000_000;
        recordPrismaTiming({
          model: params.model,
          action: params.action,
          durationMs,
        });
      }
    });

    if (process.env.NODE_ENV === 'development') {
      (
        this as unknown as {
          $on: (
            event: string,
            cb: (e: { duration: number; query: string }) => void,
          ) => void;
        }
      ).$on('query', (event) => {
        this.devQueryCount += 1;
        if (event.duration > 50) {
          this.logger.debug(
            `[Prisma #${this.devQueryCount}] ${event.duration}ms — ${event.query.slice(0, 120)}`,
          );
        }
      });
    }
  }

  async onModuleDestroy() {
    await this.$disconnect();
    this.logger.log('Connexion Prisma fermée');
  }

  async findUserByIdOrClerkId(identifier: string) {
    if (!identifier) return null;
    return this.user.findFirst({
      where: {
        OR: [{ clerkId: identifier }, { id: identifier }],
      },
      select: {
        id: true,
        clerkId: true,
        nom: true,
        email: true,
        avatarUrl: true,
        role: true,
        ville: true,
        langue: true,
        onboardingCompletedAt: true,
      },
    });
  }
}
