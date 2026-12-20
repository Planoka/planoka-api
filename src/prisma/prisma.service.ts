import { Injectable, OnModuleDestroy, Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { recordPrismaTiming } from '../common/timing/request-timing';

const globalForPrisma = globalThis as unknown as {
  __planokaPrisma?: PrismaClient;
};

function createPooledPrismaOptions() {
  const isDev = process.env.NODE_ENV === 'development';
  return {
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
    super(createPooledPrismaOptions() as never);

    if (!globalForPrisma.__planokaPrisma) {
      globalForPrisma.__planokaPrisma = this;
    }

    this.$use(async (params, next) => {
      const startNs = process.hrtime.bigint();
      try {
        return await next(params);
      } finally {
        const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
        recordPrismaTiming({
          model: params.model,
          action: params.action,
          durationMs,
        });
      }
    });

    if (process.env.NODE_ENV === 'development') {
      (this as unknown as { $on: (event: string, cb: (e: { duration: number; query: string }) => void) => void }).$on(
        'query',
        (event) => {
          this.devQueryCount += 1;
          if (event.duration > 50) {
            this.logger.debug(
              `[Prisma #${this.devQueryCount}] ${event.duration}ms — ${event.query.slice(0, 120)}`,
            );
          }
        },
      );
    }
  }

  async onModuleDestroy() {
    await this.$disconnect();
    this.logger.log('🔌 Connexion Prisma fermée');
  }

  async findUserByIdOrClerkId(identifier: string) {
    if (!identifier) return null;
    return this.user.findFirst({
      where: {
        OR: [{ clerkId: identifier }, { id: identifier }],
      },
    });
  }
}
